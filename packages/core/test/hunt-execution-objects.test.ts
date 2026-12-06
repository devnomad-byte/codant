import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  ownedFileFacts,
  sameOwnedFileMetadata,
  type OwnedFileFacts,
} from "../src/ant/file-version.js";
import { HuntExecutionFilesystem } from "../src/ant/hunt-execution-filesystem.js";
import { copyExecutionObjectStore } from "../src/ant/hunt-execution-objects.js";
import type { GitRepositoryContext } from "../src/ant/hunt-git-context.js";
import { HuntSnapshotIO, type Held } from "../src/ant/hunt-snapshot-io.js";
import type {
  GitObjectFileCapture,
  GitObjectStoreCapture,
} from "../src/ant/hunt-snapshot-objects.js";
import { filesystemPathKey, PrivateRuntimeDirectoryCreation } from "../src/platform.js";
import type * as NativeArtifact from "../src/sandbox/windows-native-artifact.js";

// Resource location only: inspect, broker creation, ACL checks and FD ownership remain real.
vi.mock("../src/sandbox/windows-native-artifact.js", async (original) => {
  const actual = await original<typeof NativeArtifact>();
  return {
    ...actual,
    windowsNativeDirectory: () =>
      process.env.CODANT_TEST_NATIVE_DIR ?? actual.windowsNativeDirectory(),
  };
});

const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const slash = (path: string): string => path.split(sep).join("/");
const objectRoot = (
  sourcePath: string,
  privatePath = "common/objects",
  alternate?: string,
): GitObjectStoreCapture["roots"][number] => ({
  sourcePath,
  privatePath,
  alternates: alternate === undefined ? [] : [alternate],
  alternatesPresent: alternate !== undefined,
});

async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}

async function fixture() {
  const home = await realpath(homedir());
  const requested = join(home, `codant-object-copy-${randomUUID()}`);
  const creation = new PrivateRuntimeDirectoryCreation(requested, () => {});
  // A failed/unknown creation is retained, never adopted for recursive cleanup.
  await creation.ready;
  await creation.drain();
  const root = await realpath(requested);
  const identity = await lstat(root, { bigint: true });
  const handles = new Set<Held>();
  const operations = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  let processes = 0;
  const physical = new HuntSnapshotIO({
    handles,
    operations,
    guard() {},
    notify() {},
    rejectIO: (_operation, error) => failures.push(error),
    rejectClose: (error) => failures.push(error),
  });
  const filesystem = new HuntExecutionFilesystem({
    artifactRoot: root,
    physical,
    guard() {},
    runtimeGuard() {},
    metadata() {},
    assertEntry() {
      throw new Error("object copy must not read a working-tree entry");
    },
    facts: ownedFileFacts,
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
      throw new Error("fixture path escaped new root");
  };
  const write = async (path: string, bytes: string | Buffer): Promise<void> => {
    inside(path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  };
  const git = async (
    gitDir: string,
    args: string[],
    input = "",
    objectDir?: string,
  ): Promise<string> => {
    inside(gitDir);
    if (objectDir !== undefined) inside(objectDir);
    // Fixed local plumbing only: no init templates, hooks, network, project scripts or cleanup commands.
    if (
      !["hash-object", "pack-objects", "mktree", "update-index", "write-tree"].includes(
        args[0] ?? "",
      )
    )
      throw new Error("unapproved fixture Git command");
    const executable = process.env.CODANT_TEST_GIT;
    if (executable === undefined || !isAbsolute(executable))
      throw new Error("set CODANT_TEST_GIT to the inspected absolute Git executable");
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env))
      if (/^(PATH|SystemRoot|WINDIR|SystemDrive)$/iu.test(key)) env[key] = value;
    Object.assign(env, {
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "home"),
      TEMP: join(root, "temp"),
      TMP: join(root, "temp"),
      TMPDIR: join(root, "temp"),
      GIT_DIR: gitDir,
      GIT_WORK_TREE: join(root, "worktree"),
      GIT_INDEX_FILE: join(gitDir, "index"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "empty"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      LC_ALL: "C",
      ...(objectDir === undefined ? {} : { GIT_OBJECT_DIRECTORY: objectDir }),
    });
    return await new Promise<string>((resolve, reject) => {
      const configuration = {
        "core.hooksPath": join(root, "hooks"),
        "core.attributesFile": join(root, "empty"),
        "gc.auto": "0",
        "maintenance.auto": "false",
        "pack.threads": "1",
        "protocol.allow": "never",
      };
      const child = spawn(
        executable,
        [
          ...Object.entries(configuration).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
          ...args,
        ],
        { cwd: root, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      processes++;
      const stdout: Buffer[] = [],
        stderr: Buffer[] = [];
      let size = 0,
        failure: unknown;
      const stop = (error: unknown): void => {
        failure ??= error;
        child.kill();
      };
      const timer = setTimeout(() => stop(new Error("bounded fixture Git expired")), 10000);
      for (const [stream, chunks] of [
        [child.stdout, stdout],
        [child.stderr, stderr],
      ] as const)
        stream.on("data", (raw: Buffer) => {
          size += raw.length;
          if (size > 65536) stop(new Error("bounded fixture Git output exceeded"));
          else chunks.push(Buffer.from(raw));
        });
      child.once("error", (error) => {
        failure ??= error;
      });
      child.stdin.once("error", stop);
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        processes--;
        if (failure !== undefined) reject(failure);
        else if (code !== 0 || signal !== null)
          reject(new Error(Buffer.concat(stderr).toString("utf8")));
        else resolve(Buffer.concat(stdout).toString("utf8").trim());
      });
      child.stdin.end(input);
    });
  };
  const setup = async (): Promise<string> => {
    for (const name of ["home", "temp", "hooks", "worktree"])
      await mkdir(join(root, name), { mode: 0o700 });
    await write(join(root, "empty"), "");
    const source = join(root, "source.git");
    await write(join(source, "HEAD"), "ref: refs/heads/fixture\n");
    await write(join(source, "config"), "[core]\nrepositoryformatversion = 0\nbare = false\n");
    for (const path of [
      join(source, "refs"),
      join(source, "objects"),
      join(root, "alternate-one"),
      join(root, "alternate-two"),
      join(root, "seed-objects"),
    ])
      await mkdir(path, { mode: 0o700 });
    return source;
  };
  // The issuer/context port is substituted; payload facts, files, stream copier and Snapshot IO are real.
  const capture = async (roots: GitObjectStoreCapture["roots"]) => {
    const facts = new Map<string, OwnedFileFacts>();
    const original = new Map<string, { facts: OwnedFileFacts; sha256: string }>();
    const context = Object.freeze({}) as GitRepositoryContext;
    const files: GitObjectFileCapture[] = [];
    let active = true;
    const guard = (): void => {
      if (!active) throw new Error("fixture capture retired");
    };
    const visit = async (directory: string, privatePath: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name),
          target = `${privatePath}/${entry.name}`;
        if (entry.isDirectory()) {
          await visit(path, target);
          continue;
        }
        if (!entry.isFile() || entry.isSymbolicLink())
          throw new Error("fixture object is not a regular file");
        // Git creates read-only objects; freeze only after private payload permissions are established.
        await chmod(path, 0o600);
        const before = ownedFileFacts(await lstat(path, { bigint: true }));
        const bytes = await readFile(path);
        original.set(path, { facts: before, sha256: digest(bytes) });
        if (target.endsWith("/info/alternates")) continue;
        facts.set(path, before);
        const version = Object.fromEntries(
          Object.entries(before).map(([key, value]) => [key, String(value)]),
        ) as GitObjectFileCapture["version"];
        files.push(
          Object.freeze({
            context,
            sourcePath: path,
            privatePath: target,
            version,
            payload: Object.freeze({ path, bytes: bytes.length, sha256: digest(bytes) }),
            assertCurrent: guard,
            assert: guard,
          }),
        );
      }
    };
    for (const entry of roots) await visit(entry.sourcePath, entry.privatePath);
    const store: GitObjectStoreCapture = Object.freeze({
      context,
      roots,
      files,
      compatObjectMap: null,
      sourceObjectStorePreserved: true,
      assertCurrent: guard,
      assert: guard,
      check: async () => {
        guard();
      },
    });
    return {
      store,
      original,
      refs: { filesystem, physical, payloadFacts: (path: string) => facts.get(path), guard },
      retire: () => {
        active = false;
      },
    };
  };
  return {
    root,
    physical,
    filesystem,
    handles,
    operations,
    failures,
    write,
    git,
    setup,
    capture,
    async close() {
      await creation.drain();
      await Promise.allSettled([...operations]);
      // Unconfirmed original resources retain the fixture; never force-close or erase ownership facts.
      expect({ handles: handles.size, operations: operations.size, processes }).toEqual({
        handles: 0,
        operations: 0,
        processes: 0,
      });
      const now = await lstat(root, { bigint: true });
      if (
        filesystemPathKey(await realpath(root)) !== filesystemPathKey(requested) ||
        dirname(root) !== home ||
        now.isSymbolicLink() ||
        !now.isDirectory() ||
        now.dev !== identity.dev ||
        now.ino !== identity.ino
      )
        throw new Error("fixture cleanup root identity changed");
      await rm(root, { recursive: true });
    },
  };
}

describe("independent Hunt execution object store", () => {
  it("copies loose, pack/idx and recursive alternates without freshening the frozen source", async () => {
    await withFixture(async (f) => {
      const source = await f.setup();
      const main = join(source, "objects"),
        first = join(f.root, "alternate-one"),
        second = join(f.root, "alternate-two");
      const loose = await f.git(source, ["hash-object", "-w", "--stdin"], "main blob\n");
      const deep = await f.git(
        source,
        ["hash-object", "-w", "--stdin"],
        "recursive blob\n",
        second,
      );
      const packed = await f.git(
        source,
        ["hash-object", "-w", "--stdin"],
        "packed blob\n",
        join(f.root, "seed-objects"),
      );
      await mkdir(join(first, "pack"), { mode: 0o700 });
      const pack = await f.git(
        source,
        ["pack-objects", join(first, "pack", "pack")],
        `${packed}\n`,
        join(f.root, "seed-objects"),
      );
      expect(pack).toMatch(/^[a-f0-9]{40}$/u);
      await f.write(join(main, "info", "alternates"), slash(first) + "\n");
      await f.write(join(first, "info", "alternates"), slash(second) + "\n");
      const rows = `100644 blob ${deep}\tdeep.txt\n100644 blob ${loose}\tmain.txt\n100644 blob ${packed}\tpacked.txt\n`;
      const tree = await f.git(source, ["mktree"], rows);
      const captured = await f.capture([
        objectRoot(main, "common/objects", "object-alternates/1"),
        objectRoot(first, "object-alternates/1", "object-alternates/2"),
        objectRoot(second, "object-alternates/2"),
      ]);
      const common = await f.filesystem.directory(join(f.root, "execution.git"));
      await copyExecutionObjectStore(captured.refs, captured.store, common);
      const destinations = new Map([
        ["common/objects", join(common, "objects")],
        ["object-alternates/1", join(common, "codant-object-alternates", "1")],
        ["object-alternates/2", join(common, "codant-object-alternates", "2")],
      ]);
      for (const file of captured.store.files) {
        const entry = captured.store.roots.find((root) =>
          file.privatePath.startsWith(root.privatePath + "/"),
        );
        if (entry === undefined) throw new Error("missing copied graph root");
        const destination = destinations.get(entry.privatePath);
        if (destination === undefined) throw new Error("missing destination root");
        const target = join(
          destination,
          ...file.privatePath.slice(entry.privatePath.length + 1).split("/"),
        );
        expect(digest(await readFile(target))).toBe(file.payload.sha256);
        expect((await lstat(target, { bigint: true })).ino).not.toBe(
          lstatSync(file.payload.path, { bigint: true }).ino,
        );
      }
      expect(
        captured.store.files.some((file) => file.privatePath.endsWith(`pack-${pack}.pack`)),
      ).toBe(true);
      expect(
        captured.store.files.some((file) => file.privatePath.endsWith(`pack-${pack}.idx`)),
      ).toBe(true);
      for (const [from, to] of [
        ["common/objects", "object-alternates/1"],
        ["object-alternates/1", "object-alternates/2"],
      ] as const) {
        const parent = destinations.get(from),
          target = destinations.get(to);
        if (parent === undefined || target === undefined) throw new Error("missing alternate root");
        expect(await readFile(join(parent, "info", "alternates"), "utf8")).toBe(
          slash(target) + "\n",
        );
      }
      await f.filesystem.directory(join(common, "refs"));
      await f.write(join(common, "HEAD"), "ref: refs/heads/fixture\n");
      await f.write(join(common, "config"), "[core]\nrepositoryformatversion = 0\nbare = false\n");
      expect(await f.git(common, ["hash-object", "-w", "--stdin"], "main blob\n")).toBe(loose);
      expect(await f.git(common, ["hash-object", "-w", "--stdin"], "recursive blob\n")).toBe(deep);
      expect(await f.git(common, ["hash-object", "-w", "--stdin"], "packed blob\n")).toBe(packed);
      await f.git(common, ["update-index", "--index-info"], rows.replaceAll(" blob ", " "));
      expect(await f.git(common, ["write-tree"])).toBe(tree);
      for (const [path, original] of captured.original) {
        expect(sameOwnedFileMetadata(original.facts, await lstat(path, { bigint: true }))).toBe(
          true,
        );
        expect(digest(await readFile(path))).toBe(original.sha256);
      }
      expect(f.failures).toEqual([]);
      captured.retire();
    });
  }, 60000);

  it("rejects changed original payload metadata before accepting its bytes", async () => {
    await withFixture(async (f) => {
      const path = join(f.root, "payloads", "aa", "object");
      await f.write(path, "captured payload");
      const captured = await f.capture([objectRoot(join(f.root, "payloads"))]);
      await writeFile(path, "different length after capture");
      const common = await f.filesystem.directory(join(f.root, "execution.git"));
      await expect(copyExecutionObjectStore(captured.refs, captured.store, common)).rejects.toThrow(
        "原payload实体或版本变化",
      );
      expect(f.failures).toEqual([]);
    });
  }, 30000);

  it("rejects a failed first source-close receipt even after the real FD has closed", async () => {
    await withFixture(async (f) => {
      const path = join(f.root, "payloads", "aa", "object");
      await f.write(path, "close receipt fixture");
      const captured = await f.capture([objectRoot(join(f.root, "payloads"))]);
      const common = await f.filesystem.directory(join(f.root, "execution.git"));
      const actualClose = f.physical.close.bind(f.physical);
      const expected = captured.refs.payloadFacts(path);
      if (expected === undefined) throw new Error("missing captured payload facts");
      const sentinel = new Error("injected source-close receipt failure");
      let injected = 0;
      // Fault only the receipt at the original IO port, after genuine close; no native leak is simulated.
      const close = vi.spyOn(f.physical, "close").mockImplementation(async (held) => {
        const source =
          held.handle !== undefined &&
          "stat" in held.handle &&
          sameOwnedFileMetadata(ownedFileFacts(await held.handle.stat({ bigint: true })), expected);
        await actualClose(held);
        if (source) {
          injected++;
          throw sentinel;
        }
      });
      try {
        const failure = await copyExecutionObjectStore(captured.refs, captured.store, common).catch(
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toContain(sentinel);
        expect(injected).toBe(1);
        expect(f.failures).toEqual([]);
      } finally {
        close.mockRestore();
      }
    });
  }, 30000);
});
