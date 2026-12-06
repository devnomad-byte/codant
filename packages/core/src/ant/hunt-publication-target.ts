import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { Dir } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { dirname } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { captureWriteRoot } from "./write-domain.js";
import type { WriteRoot } from "./write-domain.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type {
  HuntCapturedTargetFacts,
  HuntCapturedSourceFacts,
} from "./hunt-captured-source-facts.js";
import type { HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import { huntPublicationFactsSHA256 } from "./hunt-candidate-install.js";

export type HuntPublicationParent = Readonly<{
  path: string;
  version: Readonly<Record<string, string>>;
  namesSHA256: string;
  assertCurrent: () => Promise<void>;
}>;
export type HuntPublicationTarget = Readonly<{
  purpose: "publication";
  candidate: HuntMergeCandidate;
  scopeRoot: WriteRoot;
  originalVersion: Readonly<Record<string, string>>;
  fileEntities: readonly string[];
  factsSHA256: string;
  backupParent: HuntPublicationParent;
  assertCurrent: () => void;
}>;

/** The original Snapshot owns every physical read and the original first-close promise. */
export async function createHuntPublicationTarget(
  issuer: HuntCapturedSourceFacts,
  original: HuntCapturedTargetFacts,
  candidate: HuntMergeCandidate,
  physical: HuntSnapshotIO,
  guard: () => void,
): Promise<HuntPublicationTarget> {
  issuer.assert(original);
  candidate.assertCurrent();
  if (
    original.tree !== candidate.ours ||
    filesystemPathKey(original.root) !== filesystemPathKey(candidate.semanticRoot)
  )
    throw new Error("发布目标缺同原完整target Snapshot及实际semanticRoot");
  const entries: ReadonlyMap<string, SnapshotEntry> = issuer.copy(original);
  const captured = entries.get(original.root)?.facts;
  if (captured === undefined) throw new Error("原完整发布target缺root事实");
  const root = captureWriteRoot(original.root);
  if (root.entity === undefined || root.path !== root.physical)
    throw new Error("发布目标真实根身份或canonical路径未确认");
  const fileEntities = new Set<string>();
  for (const entry of entries.values()) {
    if ((entry.facts.mode & 0o170000n) !== 0o100000n) continue;
    if (entry.facts.nlink < 1n || entry.facts.ino <= 0n || entry.facts.dev < 0n)
      throw new Error("发布原业务文件实体未知，不能确认rename-only保留");
    // Existing hardlinked files are retained by rename; publication never writes their inode.
    fileEntities.add("inode:" + entry.facts.dev + ":" + entry.facts.ino);
  }
  const assertCurrent = (): void => {
    guard();
    issuer.assert(original);
    candidate.assertCurrent();
    const now = lstatSync(root.path, { bigint: true });
    if (
      !now.isDirectory() ||
      now.isSymbolicLink() ||
      now.dev !== captured.dev ||
      now.ino !== captured.ino ||
      now.uid !== captured.uid ||
      filesystemPathKey(realpathSync(root.path)) !== root.key
    )
      throw new Error("本次发布原target根实体或canonical边界变化");
  };
  const parentPath = dirname(root.path);
  const readParent = async (): Promise<{
    facts: SnapshotEntry["facts"];
    names: Set<string>;
    namesSHA256: string;
  }> => {
    assertCurrent();
    const before = await physical.io(() => lstat(parentPath, { bigint: true }));
    if (
      !before.isDirectory() ||
      before.isSymbolicLink() ||
      before.ino <= 0n ||
      before.dev !== captured.dev ||
      filesystemPathKey(await physical.io(() => realpath(parentPath))) !==
        filesystemPathKey(parentPath)
    )
      throw new Error("备份父目录缺同设备canonical原实体，未开始发布");
    const facts = Object.freeze({
      dev: before.dev,
      ino: before.ino,
      size: before.size,
      mtimeNs: before.mtimeNs,
      ctimeNs: before.ctimeNs,
      mode: before.mode,
      uid: before.uid,
      nlink: before.nlink,
    });
    const held = await physical.acquire(() =>
      opendir(parentPath, {
        encoding: "buffer" as BufferEncoding,
        bufferSize: 1,
        recursive: false,
      }),
    );
    const names = new Set<string>();
    let failed = false;
    let failure: unknown;
    try {
      for (;;) {
        assertCurrent();
        const item = await physical.io(() => (held.handle as Dir).read());
        if (item === null) break;
        const raw = physical.directoryNameBytes(item);
        if (
          raw === undefined ||
          !Buffer.from(raw.toString("utf8")).equals(raw) ||
          names.has(raw.toString("utf8"))
        )
          throw new Error("备份父目录包含不可逆名字或重复实体");
        names.add(raw.toString("utf8"));
        if (names.size > 100000) throw new Error("备份父目录超过完整名字核对预算，未开始发布");
      }
      const after = await physical.io(() => lstat(parentPath, { bigint: true }));
      if (Object.entries(facts).some(([key, value]) => Reflect.get(after, key) !== value))
        throw new Error("备份父目录读取期间完整八事实变化");
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await physical.close(held);
      } catch (closeError) {
        if (failed)
          throw new AggregateError([failure, closeError], "备份父目录读取与原首次close均失败", {
            cause: failure,
          });
        throw closeError;
      }
    }
    assertCurrent();
    return {
      facts,
      names,
      namesSHA256: createHash("sha256")
        .update(JSON.stringify([...names].sort()))
        .digest("hex"),
    };
  };
  const parent = await readParent();
  const originalParent = entries.get(parentPath);
  if (
    originalParent !== undefined &&
    (Object.entries(originalParent.facts).some(
      ([key, value]) => parent.facts[key as keyof SnapshotEntry["facts"]] !== value,
    ) ||
      originalParent.names === undefined ||
      createHash("sha256")
        .update(JSON.stringify([...originalParent.names].sort()))
        .digest("hex") !== parent.namesSHA256)
  )
    throw new Error("备份父目录与同Snapshot原immutable祖先版本不一致");
  const backupParent = Object.freeze({
    path: parentPath,
    version: Object.freeze(
      Object.fromEntries(Object.entries(parent.facts).map(([key, value]) => [key, String(value)])),
    ),
    namesSHA256: parent.namesSHA256,
    assertCurrent: async (): Promise<void> => {
      const now = await readParent();
      if (
        Object.entries(parent.facts).some(
          ([key, value]) => now.facts[key as keyof SnapshotEntry["facts"]] !== value,
        ) ||
        now.namesSHA256 !== parent.namesSHA256
      )
        throw new Error("已批准备份父目录原版本变化，未开始发布");
    },
  });
  const factsSHA256 = huntPublicationFactsSHA256(entries);
  return Object.freeze({
    purpose: "publication",
    candidate,
    scopeRoot: root,
    originalVersion: Object.freeze(
      Object.fromEntries(Object.entries(captured).map(([key, value]) => [key, String(value)])),
    ),
    fileEntities: Object.freeze([...fileEntities]),
    factsSHA256,
    backupParent,
    assertCurrent,
  });
}
