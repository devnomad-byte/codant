import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import type { GitConfigParser } from "./hunt-git-inputs.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
type ParserRefs = {
  dir: () => string;
  physical: HuntSnapshotIO;
  managed: Map<string, Facts>;
  initialize: () => Promise<void>;
  guard: () => void;
  facts: (facts: BigIntStats) => Facts;
  checkManaged: () => Promise<void>;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
};

/** Borrows the original Snapshot maps, IO and retention hooks; owns no resource or cache. */
export class HuntSnapshotParser {
  constructor(private readonly refs: ParserRefs) {}

  async prepare(): Promise<GitConfigParser> {
    await this.refs.initialize();
    const cwd = join(this.refs.dir(), "config-parser"),
      ceiling = this.refs.dir();
    if (ceiling.includes(delimiter)) throw new Error("原parser ceiling不能表达为单一真实父界");
    await this.refs.physical.io(() => mkdir(cwd, { mode: 0o700 }));
    const facts = await this.refs.physical.io(() => lstat(cwd, { bigint: true }));
    if (
      !facts.isDirectory() ||
      facts.isSymbolicLink() ||
      filesystemPathKey(await this.refs.physical.io(() => realpath(cwd))) !== filesystemPathKey(cwd)
    )
      throw new Error("原parser目录真实实体未确认");
    await this.refs.physical.io(() => assertPrivateRuntimePath(cwd, facts));
    this.refs.managed.set(cwd, this.refs.facts(facts));
    const assert = (): void => {
      this.refs.guard();
      for (const [path, original] of this.refs.managed) {
        const current = lstatSync(path, { bigint: true });
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          current.dev !== original.dev ||
          current.ino !== original.ino ||
          current.mode !== original.mode ||
          current.uid !== original.uid ||
          filesystemPathKey(realpathSync.native(path)) !== filesystemPathKey(path)
        )
          throw new Error("原parser私有目录实体或权限已变化");
      }
      for (const marker of [".git", "HEAD", "objects", "refs"]) {
        this.refs.guard();
        try {
          lstatSync(join(cwd, marker), { bigint: true });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
          throw error;
        }
        throw new Error("原parser cwd发现仓库标记，拒绝Git setup");
      }
    };
    assert();
    return Object.freeze({
      cwd,
      ceiling,
      assert,
      check: (): Promise<void> => {
        this.refs.guard();
        this.refs.beginRetain();
        const original = Promise.resolve().then(async () => {
          await this.refs.checkManaged();
          assert();
        });
        this.refs.holdRetain(original);
        return original;
      },
    });
  }
}
