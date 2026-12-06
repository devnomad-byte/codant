import { createHash } from "node:crypto";
import { lstat, opendir, readlink } from "node:fs/promises";
import type { Dir } from "node:fs";
import { basename, join } from "node:path";
import { sameFileMetadata } from "./file-version.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { GitWorkingBaseline } from "./hunt-snapshot-baseline.js";
import type { HuntPublicationParentChange } from "./hunt-candidate-publication.js";

/** Original Git/index/config inputs stay unchanged while authorized business files are installed. */
export class HuntPublicationInputs {
  readonly #working = new Set<string>();
  readonly #parents = new Map<string, SnapshotEntry>();
  readonly #acceptedParents = new Set<string>();
  constructor(
    private readonly refs: {
      entries: ReadonlyMap<string, SnapshotEntry>;
      physical: HuntSnapshotIO;
      baseline: GitWorkingBaseline;
      guard: () => void;
    },
  ) {
    refs.baseline.assert();
    for (const entry of refs.baseline.entries)
      this.#working.add(
        entry.path === "."
          ? refs.baseline.sourceRoot
          : join(refs.baseline.sourceRoot, ...entry.path.split("/")),
      );
  }
  acceptBackupParent(
    change: HuntPublicationParentChange,
    assertOriginal: (change: HuntPublicationParentChange) => void,
  ): void {
    this.refs.guard();
    assertOriginal(change);
    if (
      change.path !== change.plan.backupParent.path ||
      change.beforeNamesSHA256 !== change.plan.backupParent.namesSHA256 ||
      change.addedName !== basename(change.plan.backupRoot) ||
      this.#acceptedParents.has(change.path)
    )
      throw new Error("备份父目录变化不属于同原发布计划的一次精确mkdir");
    const entry = this.refs.entries.get(change.path);
    // Some original captures do not include the outer parent; the issuer still proves the change.
    if (entry === undefined) {
      this.#acceptedParents.add(change.path);
      return;
    }
    const names = entry.names === undefined ? undefined : new Set(entry.names);
    if (
      names === undefined ||
      names.has(change.addedName) ||
      createHash("sha256")
        .update(JSON.stringify([...names].sort()))
        .digest("hex") !== change.beforeNamesSHA256 ||
      Object.entries(entry.facts).some(
        ([key, value]) =>
          change.beforeVersion[key] !== String(value) ||
          change.plan.backupParent.version[key] !== String(value),
      )
    )
      throw new Error("原immutable祖先不是本次获批parent前像");
    names.add(change.addedName);
    if (
      createHash("sha256")
        .update(JSON.stringify([...names].sort()))
        .digest("hex") !== change.afterNamesSHA256
    )
      throw new Error("原immutable祖先名字变化超出一个获批备份目录");
    const values = change.afterVersion;
    const { dev, ino, size, mtimeNs, ctimeNs, mode, uid, nlink } = values;
    if (
      dev === undefined ||
      ino === undefined ||
      size === undefined ||
      mtimeNs === undefined ||
      ctimeNs === undefined ||
      mode === undefined ||
      uid === undefined ||
      nlink === undefined
    )
      throw new Error("真实parent变化缺完整八事实");
    const facts = Object.freeze({
      dev: BigInt(dev),
      ino: BigInt(ino),
      size: BigInt(size),
      mtimeNs: BigInt(mtimeNs),
      ctimeNs: BigInt(ctimeNs),
      mode: BigInt(mode),
      uid: BigInt(uid),
      nlink: BigInt(nlink),
    });
    if (
      facts.dev !== entry.facts.dev ||
      facts.ino !== entry.facts.ino ||
      facts.uid !== entry.facts.uid ||
      facts.mode !== entry.facts.mode ||
      facts.nlink < entry.facts.nlink ||
      facts.nlink > entry.facts.nlink + 1n
    )
      throw new Error("原immutable祖先实体或模式变化超出精确mkdir");
    this.#parents.set(change.path, { facts, names });
    this.#acceptedParents.add(change.path);
  }
  async check(): Promise<void> {
    this.refs.guard();
    for (const [path, original] of this.refs.entries) {
      this.refs.guard();
      const entry = this.#parents.get(path) ?? original;
      if (this.#working.has(path)) {
        // Mutable business entities (including replaced directories) belong to the
        // installer's complete captured map, byte proof and current ancestor checks.
        continue;
      }
      const now = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        !sameFileMetadata(entry.facts, now) ||
        entry.facts.mode !== now.mode ||
        entry.facts.uid !== now.uid ||
        entry.facts.nlink !== now.nlink
      )
        throw new Error("发布期间原Git/index/config输入实体或完整版本变化");
      if (
        entry.target !== undefined &&
        !entry.target.equals(
          await this.refs.physical.io(() => readlink(path, { encoding: "buffer" })),
        )
      )
        throw new Error("发布期间原immutable输入链接文本变化");
      if (entry.names === undefined) continue;
      const held = await this.refs.physical.acquire(() => opendir(path, { bufferSize: 1 }));
      const names = new Set(entry.names);
      let failed = false;
      let failure: unknown;
      try {
        for (;;) {
          this.refs.guard();
          const item = await this.refs.physical.io(() => (held.handle as Dir).read());
          if (item === null) break;
          if (!names.delete(item.name)) throw new Error("原immutable输入目录出现未知名字");
        }
        if (
          names.size !== 0 ||
          !sameFileMetadata(
            entry.facts,
            await this.refs.physical.io(() => lstat(path, { bigint: true })),
          )
        )
          throw new Error("原immutable输入目录名字或版本变化");
      } catch (error) {
        failed = true;
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (closeError) {
          if (failed)
            throw new AggregateError(
              [failure, closeError],
              "原publication inputs读取与首次close均失败",
              { cause: failure },
            );
          throw closeError;
        }
      }
    }
    this.refs.guard();
  }
}
