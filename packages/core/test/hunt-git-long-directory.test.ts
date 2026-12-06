import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { expect, it } from "vitest";

import { fixedGitEnvironment, gitHostPrefix, resolveHostGit } from "../src/ant/git-read.js";
import { runHuntGitProcess, type ProcessOwner } from "../src/ant/hunt-git-process.js";

// Real Windows filesystem, Git and original process/stdio owner. No models or native mocks.
// ROOT supplies a dedicated D: TEMP/TMP before this leaf; only our mkdtemp child is removed.
it.skipIf(process.platform !== "win32")(
  "reads a long linked private GIT_DIR and the same cwd without changing caller env or files",
  async () => {
    const parent = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(join(parent, "codant-long-git-")));
    const identity = await lstat(root, { bigint: true });
    const owners: ProcessOwner[] = [],
      failures: unknown[] = [];
    const assertRoot = (): void => {
      const current = lstatSync(root, { bigint: true });
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino ||
        realpathSync.native(root) !== root ||
        dirname(root) !== parent ||
        !basename(root).startsWith("codant-long-git-")
      )
        throw new Error("Original exclusive fixture root no longer confirmed");
    };
    const inside = (path: string): void => {
      const part = relative(root, path);
      if (
        !isAbsolute(path) ||
        part === "" ||
        part === ".." ||
        part.startsWith(".." + sep) ||
        isAbsolute(part)
      )
        throw new Error("Fixture operation escaped its original new root");
    };
    const inventory = async (): Promise<Record<string, string>> => {
      const rows: Record<string, string> = {};
      let entries = 0;
      const visit = async (path: string): Promise<void> => {
        if (++entries > 40) throw new Error("Unexpected fixture inventory growth");
        inside(path);
        const facts = await lstat(path);
        if (facts.isSymbolicLink()) throw new Error("Fixture acquired an unexpected link");
        const name = relative(root, path);
        if (facts.isDirectory()) {
          rows[name] = "directory";
          for (const child of await readdir(path)) await visit(join(path, child));
        } else if (facts.isFile() && facts.nlink === 1 && facts.size <= 4096) {
          rows[name] = createHash("sha256")
            .update(await readFile(path))
            .digest("hex");
        } else throw new Error("Unexpected fixture file type, sharing or size");
      };
      assertRoot();
      for (const child of await readdir(root)) await visit(join(root, child));
      return rows;
    };
    try {
      const padding = 232 - join(root, "private", "common", "worktrees", "linked").length;
      if (padding < 1 || padding > 200) throw new Error("Choose a shorter dedicated TEMP parent");
      const privateRoot = join(root, "private" + "x".repeat(padding));
      const common = join(privateRoot, "common"),
        gitDir = join(common, "worktrees", "linked");
      const worktree = join(privateRoot, "worktree");
      expect(gitDir.length).toBeGreaterThan(220);
      expect(gitDir.length).toBeLessThan(240);
      for (const directory of [gitDir, worktree, join(common, "objects"), join(common, "refs")]) {
        inside(directory);
        await mkdir(directory, { recursive: true });
      }
      for (const [path, bytes] of [
        [join(common, "config"), "[core]\nrepositoryformatversion = 0\nbare = false\n"],
        [join(common, "HEAD"), "ref: refs/heads/main\n"],
        [join(gitDir, "HEAD"), "ref: refs/heads/main\n"],
        [join(gitDir, "commondir"), "../..\n"],
        [
          join(gitDir, "gitdir"),
          relative(gitDir, join(worktree, ".git")).split(sep).join("/") + "\n",
        ],
        [join(worktree, ".git"), "gitdir: ../common/worktrees/linked\n"],
      ]) {
        if (path === undefined || bytes === undefined)
          throw new Error("Incomplete fixed fixture entry");
        inside(path);
        await writeFile(path, bytes, { flag: "wx" });
      }
      const executable = resolveHostGit({ logicalRoot: root, realRoot: root }, assertRoot);
      const env: NodeJS.ProcessEnv = Object.freeze({
        ...fixedGitEnvironment(),
        HOME: root,
        USERPROFILE: root,
        TEMP: root,
        TMP: root,
        GIT_DIR: gitDir,
        GIT_COMMON_DIR: common,
        GIT_WORK_TREE: worktree,
        GIT_OBJECT_DIRECTORY: join(common, "objects"),
        GIT_INDEX_FILE: join(gitDir, "index"),
        GIT_CEILING_DIRECTORIES: worktree,
      });
      const originalEnv = { ...env },
        originalFiles = await inventory();
      for (const cwd of [worktree, gitDir]) {
        // The second read requires GIT_DIR="."; an empty value is not a repository path.
        const cwdFacts = lstatSync(cwd, { bigint: true });
        const deadline = Date.now() + 30_000,
          controller = new AbortController();
        let remaining = 4096,
          cwdChecks = 0;
        const first = owners.length;
        const guard = (): void => {
          controller.signal.throwIfAborted();
          assertRoot();
          if (Date.now() >= deadline) throw new Error("Original fixture read budget expired");
        };
        const output = await runHuntGitProcess({
          executable,
          root: cwd,
          args: ["rev-parse", "--show-object-format=storage"],
          prefix: gitHostPrefix(),
          env,
          signal: controller.signal,
          guard,
          progress() {},
          register: (owner) => {
            owners.push(owner);
          },
          getRemaining: () => remaining,
          consumeBytes: (bytes) => {
            remaining -= bytes;
          },
          getDeadline: () => deadline,
          recordProgressFailure: (error) => {
            failures.push(error);
          },
          configInput: {
            bytes: Buffer.alloc(0),
            checkCwd: async () => {
              guard();
              cwdChecks++;
              const current = await lstat(cwd, { bigint: true });
              expect(current.isSymbolicLink()).toBe(false);
              expect([current.dev, current.ino]).toEqual([cwdFacts.dev, cwdFacts.ino]);
              expect(await realpath(cwd)).toBe(cwd);
            },
          },
        });
        expect(output.code).toBe(0);
        expect(output.stdoutBytes.toString("utf8").trim()).toBe("sha1");
        expect(output.stderrBytes.length).toBe(0);
        expect(cwdChecks).toBeGreaterThan(0);
        expect(owners).toHaveLength(first + 1);
        const owner = owners[first];
        if (owner === undefined) throw new Error("Missing original process owner");
        await owner.closed;
        expect(owner.settled).toBe(true); // Production receipt includes child + all three pipes/callbacks.
        expect(owner.cause).toBeUndefined();
        expect(env).toEqual(originalEnv);
        expect(await inventory()).toEqual(originalFiles);
      }
      expect(failures).toEqual([]);
    } finally {
      for (const owner of owners) if (!owner.settled) owner.stop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(owners.map((owner) => owner.closed)),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("Original Git closure unconfirmed; fixture retained")),
              2000,
            );
          }),
        ]);
        if (owners.some((owner) => !owner.settled))
          throw new Error("Original process/stdio unsettled; fixture retained");
        assertRoot();
        await rm(root, { recursive: true });
      } finally {
        clearTimeout(timer);
      }
    }
  },
  70_000,
);
