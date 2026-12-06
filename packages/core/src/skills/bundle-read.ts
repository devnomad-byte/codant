import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { sameFileMetadata } from "../ant/file-version.js";
import type { ToolReadBudget } from "../ant/tool-read.js";
import { filesystemPathKey } from "../platform.js";
import { skillPackageExecutable } from "./bundle-modes.js";
import type { SkillBundleFileMode } from "./bundle-modes.js";
import {
  makeSkillBundle,
  SKILL_PACKAGE_LIMITS,
  SkillPackageError,
  validSkillPackagePath,
} from "./bundle.js";
import type { SkillBundle, SkillPackageEntry } from "./bundle.js";
import { assertSkillRead } from "./read.js";
import type { SkillReadContext } from "./read.js";

export interface SkillPackageObservation {
  readonly path: string;
  readonly info: BigIntStats;
}

export interface SkillPackageSnapshot {
  readonly anchor: string;
  readonly root: string;
  readonly bundle: SkillBundle;
  readonly observations: readonly SkillPackageObservation[];
  readonly modeObservations?: readonly SkillPackageObservation[];
}

async function checked<T>(context: SkillReadContext, run: () => Promise<T>): Promise<T> {
  assertSkillRead(context);
  const value = await run();
  assertSkillRead(context);
  return value;
}

function inside(root: string, path: string): boolean {
  const part = relative(filesystemPathKey(root), filesystemPathKey(path));
  return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

/** Only anchored ordinary directories/files; no link is followed inside the chosen namespace. */
export async function skillPackagePath(
  anchor: string,
  path: string,
  context: SkillReadContext,
): Promise<string> {
  anchor = resolve(anchor);
  path = resolve(path);
  if (!inside(anchor, path)) throw new SkillPackageError("source-boundary");
  const anchorInfo = await checked(context, () => lstat(anchor, { bigint: true }));
  if (!anchorInfo.isDirectory() || anchorInfo.isSymbolicLink())
    throw new SkillPackageError("anchor-type");
  const physical = await checked(context, () => realpath(anchor));
  const parts = relative(anchor, path).split(sep).filter(Boolean);
  if (parts.length > 128) throw new SkillPackageError("ancestor-limit");
  let current = physical;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = await checked(context, () => lstat(current, { bigint: true }));
    if (
      info.isSymbolicLink() ||
      (!info.isDirectory() && (index !== parts.length - 1 || !info.isFile()))
    )
      throw new SkillPackageError("source-type");
    const actual = await checked(context, () => realpath(current));
    if (filesystemPathKey(actual) !== filesystemPathKey(current) || !inside(physical, actual))
      throw new SkillPackageError("source-boundary");
  }
  const after = await checked(context, () => lstat(anchor, { bigint: true }));
  if (anchorInfo.dev !== after.dev || anchorInfo.ino !== after.ino)
    throw new SkillPackageError("anchor-changed");
  return current;
}

/** Complete but bounded bytes; failure closure transfers only this original descriptor. */
export async function readSkillPackageFile(
  anchor: string,
  path: string,
  context: SkillReadContext,
  budget: ToolReadBudget,
  limit: number,
): Promise<{ content: Buffer; info: BigIntStats; path: string }> {
  const actual = await skillPackagePath(anchor, path, context);
  const before = await checked(context, () => lstat(actual, { bigint: true }));
  if (!before.isFile() || before.size > BigInt(limit)) throw new SkillPackageError("file-limit");
  if (before.size > BigInt(budget.remainingBytes)) throw new SkillPackageError("read-budget");
  assertSkillRead(context);
  const file = await open(actual, "r");
  let result: { content: Buffer; info: BigIntStats; path: string } | undefined;
  let failed = false;
  let failure: unknown;
  try {
    const info = await checked(context, () => file.stat({ bigint: true }));
    if (!info.isFile() || !sameFileMetadata(before, info))
      throw new SkillPackageError("source-changed");
    const content = Buffer.alloc(Number(info.size));
    let used = 0;
    while (used < content.length) {
      if (budget.remainingBytes <= 0) throw new SkillPackageError("read-budget");
      const length = Math.min(8192, content.length - used, budget.remainingBytes);
      const { bytesRead } = await checked(context, () => file.read(content, used, length, used));
      if (bytesRead === 0) throw new SkillPackageError("source-changed");
      budget.remainingBytes -= bytesRead;
      used += bytesRead;
    }
    const after = await checked(context, () => file.stat({ bigint: true }));
    const current = await skillPackagePath(anchor, path, context);
    const latest = await checked(context, () => lstat(current, { bigint: true }));
    if (
      filesystemPathKey(current) !== filesystemPathKey(actual) ||
      !sameFileMetadata(info, after) ||
      !sameFileMetadata(info, latest)
    )
      throw new SkillPackageError("source-changed");
    result = { content, info: after, path: actual };
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await file.close();
  } catch (close) {
    context.owner.capture(context.scope, {
      cause: failed
        ? new AggregateError([failure, close], "技能包读取及关闭未确认", { cause: failure })
        : close,
      confirmClose: () => file.close(),
    });
  }
  if (failed) throw failure;
  assertSkillRead(context);
  if (result === undefined) throw new SkillPackageError("read-unconfirmed");
  return result;
}

/** Reinspect the same complete tree without rereading file contents. */
export async function assertSkillPackageSnapshot(
  snapshot: Pick<SkillPackageSnapshot, "anchor" | "root" | "observations" | "modeObservations">,
  context: SkillReadContext,
): Promise<void> {
  for (const observed of [...snapshot.observations, ...(snapshot.modeObservations ?? [])]) {
    const path = await skillPackagePath(snapshot.anchor, observed.path, context);
    const current = await checked(context, () => lstat(path, { bigint: true }));
    if (
      filesystemPathKey(path) !== filesystemPathKey(observed.path) ||
      !sameFileMetadata(observed.info, current)
    )
      throw new SkillPackageError("source-changed");
  }
}

/** The iterator is manually bounded and closed; empty directories are actual package entries. */
export async function readSkillPackage(
  anchor: string,
  path: string,
  context: SkillReadContext,
  budget: ToolReadBudget = { remainingBytes: SKILL_PACKAGE_LIMITS.totalBytes },
  modes: readonly SkillBundleFileMode[] = [],
): Promise<SkillPackageSnapshot> {
  const root = await skillPackagePath(anchor, path, context);
  const entries: SkillPackageEntry[] = [];
  const observations: SkillPackageObservation[] = [];
  const visit = async (directoryPath: string, prefix: string): Promise<void> => {
    const before = await checked(context, () => lstat(directoryPath, { bigint: true }));
    if (!before.isDirectory()) throw new SkillPackageError("source-type");
    assertSkillRead(context);
    const directory = await opendir(directoryPath, { bufferSize: 16 });
    let failed = false;
    let failure: unknown;
    try {
      assertSkillRead(context);
      for (;;) {
        const entry = await checked(context, () => directory.read());
        if (entry === null) break;
        if (entries.length >= SKILL_PACKAGE_LIMITS.entries)
          throw new SkillPackageError("entry-limit");
        const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (!validSkillPackagePath(name)) throw new SkillPackageError("invalid-path");
        const child = join(directoryPath, entry.name);
        const actual = await skillPackagePath(anchor, child, context);
        const info = await checked(context, () => lstat(actual, { bigint: true }));
        if (info.isDirectory()) {
          entries.push({ kind: "directory", path: name });
          await visit(actual, name);
        } else if (info.isFile()) {
          const file = await readSkillPackageFile(
            anchor,
            child,
            context,
            budget,
            SKILL_PACKAGE_LIMITS.fileBytes,
          );
          entries.push({
            kind: "file",
            path: name,
            content: file.content,
            executable: skillPackageExecutable(name, file.content, file.info.mode, modes),
          });
          observations.push({ path: file.path, info: file.info });
        } else throw new SkillPackageError("source-type");
      }
      const after = await checked(context, () => lstat(directoryPath, { bigint: true }));
      if (!sameFileMetadata(before, after)) throw new SkillPackageError("source-changed");
      observations.push({ path: directoryPath, info: after });
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      await directory.close();
    } catch (close) {
      context.owner.capture(context.scope, {
        cause: failed
          ? new AggregateError([failure, close], "技能包目录及关闭未确认", { cause: failure })
          : close,
        confirmClose: () => directory.close(),
      });
    }
    if (failed) throw failure;
    assertSkillRead(context);
  };
  await visit(root, "");
  const snapshot = {
    anchor: resolve(anchor),
    root,
    bundle: makeSkillBundle(entries),
    observations,
  };
  await assertSkillPackageSnapshot(snapshot, context);
  return snapshot;
}
