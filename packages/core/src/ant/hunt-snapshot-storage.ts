import type { BigIntStats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import { contains } from "./read-boundary.js";

type Facts = SnapshotEntry["facts"];

/** Storage boundaries borrow the same Snapshot maps, original initialization and accepted IO. */
export class HuntSnapshotStorage {
  constructor(
    private readonly refs: {
      root: () => string | undefined;
      setRoot: (root: string) => void;
      sourceRoot: () => string;
      artifactDir: () => string;
      dir: () => string;
      physical: HuntSnapshotIO;
      entries: Map<string, SnapshotEntry>;
      managed: Map<string, Facts>;
      same: (a: Facts, b: Facts) => boolean;
      facts: (facts: BigIntStats) => Facts;
    },
  ) {}
  async boundary(path: string): Promise<void> {
    const root = this.refs.root();
    if (
      root === undefined ||
      !contains(root, path, true) ||
      filesystemPathKey(await this.refs.physical.io(() => realpath(this.refs.sourceRoot()))) !==
        filesystemPathKey(root)
    )
      throw new Error("原基线根边界发生变化");
    let ancestor = dirname(path);
    for (;;) {
      const entry = this.refs.entries.get(ancestor);
      if (entry !== undefined) {
        const current = await this.refs.physical.io(() => lstat(ancestor, { bigint: true }));
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          !this.refs.same(entry.facts, current) ||
          filesystemPathKey(await this.refs.physical.io(() => realpath(ancestor))) !==
            filesystemPathKey(ancestor)
        )
          throw new Error("原源祖先实体、版本或边界变化");
      }
      if (ancestor === root || ancestor === dirname(ancestor)) break;
      ancestor = dirname(ancestor);
    }
  }

  async checkManaged(): Promise<void> {
    for (const [path, original] of this.refs.managed) {
      const current = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        original.dev !== current.dev ||
        original.ino !== current.ino ||
        original.mode !== current.mode ||
        original.uid !== current.uid ||
        filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
          filesystemPathKey(path)
      )
        throw new Error("原基线payload目录被替换");
      await this.refs.physical.io(() => assertPrivateRuntimePath(path, current));
    }
  }

  async initialize(): Promise<void> {
    this.refs.setRoot(await this.refs.physical.io(() => realpath(this.refs.sourceRoot())));
    for (const path of [this.refs.artifactDir(), this.refs.dir()]) {
      if (path === this.refs.dir()) await this.refs.physical.io(() => mkdir(path, { mode: 0o700 }));
      const facts = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        !facts.isDirectory() ||
        facts.isSymbolicLink() ||
        filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
          filesystemPathKey(path)
      )
        throw new Error("原payload目录边界未确认");
      await this.refs.physical.io(() => assertPrivateRuntimePath(path, facts));
      this.refs.managed.set(path, this.refs.facts(facts));
    }
  }
}
