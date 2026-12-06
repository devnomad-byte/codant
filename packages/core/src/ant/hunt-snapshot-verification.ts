import type { BigIntStats, Dir } from "node:fs";
import { lstat, opendir, readlink } from "node:fs/promises";
import { join } from "node:path";

import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type SnapshotEntry = { facts: Facts; names?: Set<string>; target?: Buffer };
type VerificationRefs = {
  physical: HuntSnapshotIO;
  payloads: Map<string, Facts>;
  entries: Map<string, SnapshotEntry>;
  checkManaged: () => Promise<void>;
  same: (before: Facts, after: Facts) => boolean;
  boundary: (path: string) => Promise<void>;
};

/** Full baseline terminal checks borrow original Snapshot maps and physical IO. */
export class HuntSnapshotVerification {
  constructor(private readonly refs: VerificationRefs) {}

  async verify(): Promise<void> {
    await this.refs.checkManaged();
    for (const [path, original] of this.refs.payloads) {
      if (
        !this.refs.same(original, await this.refs.physical.io(() => lstat(path, { bigint: true })))
      )
        throw new Error("原已闭合payload版本发生变化");
    }
    for (const [path, entry] of this.refs.entries) {
      await this.refs.boundary(path);
      if (
        !this.refs.same(
          entry.facts,
          await this.refs.physical.io(() => lstat(path, { bigint: true })),
        )
      )
        throw new Error("完整基线终核发现源版本变化");
      if (
        entry.target !== undefined &&
        !entry.target.equals(
          await this.refs.physical.io(() => readlink(path, { encoding: "buffer" })),
        )
      )
        throw new Error("原链接文本版本变化");
      if (entry.names === undefined) continue;
      const held = await this.refs.physical.acquire(
        () =>
          opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1, recursive: false }),
        { path, phase: "opendir" },
      );
      const remaining = new Set(entry.names);
      let failure: unknown;
      try {
        for (;;) {
          await this.refs.boundary(join(path, ".entry"));
          const item = await this.refs.physical.io(() => (held.handle as Dir).read());
          if (item === null) break;
          const raw = this.refs.physical.directoryNameBytes(item);
          if (
            raw === undefined ||
            !Buffer.from(raw.toString("utf8")).equals(raw) ||
            !remaining.delete(raw.toString("utf8"))
          )
            throw new Error("原目录最终集合变化");
        }
        if (
          remaining.size !== 0 ||
          !this.refs.same(
            entry.facts,
            await this.refs.physical.io(() => lstat(path, { bigint: true })),
          )
        )
          throw new Error("原完整目录集合或版本未确认");
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (error) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), error],
            "原目录终核与首次关闭失败",
          );
        }
      }
    }
  }
}
