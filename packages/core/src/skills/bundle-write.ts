import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { sameFileMetadata } from "../ant/file-version.js";
import { makeSkillBundle, SkillPackageError } from "./bundle.js";
import type { SkillBundle } from "./bundle.js";
import { skillPackagePath } from "./bundle-read.js";
import { assertSkillRead } from "./read.js";
import type { SkillReadContext } from "./read.js";

export interface SkillPackageDirectory {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

async function directoryIdentity(
  anchor: string,
  path: string,
  context: SkillReadContext,
  expected?: SkillPackageDirectory,
): Promise<SkillPackageDirectory> {
  const actual = await skillPackagePath(anchor, path, context);
  assertSkillRead(context);
  const info = await lstat(actual, { bigint: true });
  assertSkillRead(context);
  if (
    !info.isDirectory() ||
    (expected !== undefined &&
      (filesystemPathKey(actual) !== filesystemPathKey(expected.path) ||
        info.dev !== expected.dev ||
        info.ino !== expected.ino))
  )
    throw new SkillPackageError("write-directory-changed");
  return { path: actual, dev: info.dev, ino: info.ino };
}

async function assertWriteDirectories(
  anchor: string,
  path: string,
  context: SkillReadContext,
  known: readonly SkillPackageDirectory[],
): Promise<void> {
  for (const directory of known) {
    const child = relative(filesystemPathKey(directory.path), filesystemPathKey(path));
    if (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
      await directoryIdentity(anchor, directory.path, context, directory);
  }
}

/** Only parents of fixed managed targets are created; existing directories are never chmod'ed. */
export async function ensureSkillPackageParents(
  anchor: string,
  path: string,
  context: SkillReadContext,
): Promise<readonly SkillPackageDirectory[]> {
  anchor = resolve(anchor);
  path = resolve(path);
  const child = relative(filesystemPathKey(anchor), filesystemPathKey(path));
  if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child))
    throw new SkillPackageError("write-boundary");
  const known = [await directoryIdentity(anchor, anchor, context)];
  let current = anchor;
  for (const part of relative(anchor, path).split(sep).filter(Boolean)) {
    await assertWriteDirectories(anchor, current, context, known);
    if (part === "." || part === "..") throw new SkillPackageError("write-boundary");
    const parent = await directoryIdentity(anchor, current, context);
    current = join(current, part);
    assertSkillRead(context);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
    }
    assertSkillRead(context);
    await directoryIdentity(anchor, parent.path, context, parent);
    const directory = await directoryIdentity(anchor, current, context);
    known.push(directory);
    await assertWriteDirectories(anchor, current, context, known);
  }
  return Object.freeze(known);
}

/** No-replace creation uses wx, not a rename to a supposedly absent filename. */
export async function writeSkillPackageFileNew(
  anchor: string,
  path: string,
  content: Buffer,
  executable: boolean,
  context: SkillReadContext,
  known: readonly SkillPackageDirectory[] = [],
): Promise<void> {
  const anchorIdentity = await directoryIdentity(anchor, anchor, context);
  await assertWriteDirectories(anchor, path, context, [anchorIdentity, ...known]);
  const parent = await directoryIdentity(anchor, dirname(path), context);
  assertSkillRead(context);
  const file = await open(path, "wx", executable ? 0o700 : 0o600);
  let failed = false;
  let failure: unknown;
  let original: BigIntStats | undefined;
  let confirmed: BigIntStats | undefined;
  try {
    assertSkillRead(context);
    original = await file.stat({ bigint: true });
    assertSkillRead(context);
    if (!original.isFile() || original.size !== 0n) throw new SkillPackageError("write-file-type");
    let used = 0;
    while (used < content.length) {
      await assertWriteDirectories(anchor, path, context, [anchorIdentity, ...known]);
      await directoryIdentity(anchor, parent.path, context, parent);
      assertSkillRead(context);
      const { bytesWritten } = await file.write(
        content,
        used,
        Math.min(8192, content.length - used),
        used,
      );
      assertSkillRead(context);
      if (bytesWritten <= 0) throw new SkillPackageError("write-unconfirmed");
      used += bytesWritten;
    }
    assertSkillRead(context);
    await file.sync();
    assertSkillRead(context);
    const after = await file.stat({ bigint: true });
    assertSkillRead(context);
    const actual = await skillPackagePath(anchor, path, context);
    const latest = await lstat(actual, { bigint: true });
    assertSkillRead(context);
    if (
      after.dev !== original.dev ||
      after.ino !== original.ino ||
      latest.dev !== original.dev ||
      latest.ino !== original.ino ||
      after.size !== BigInt(content.length) ||
      !sameFileMetadata(after, latest)
    )
      throw new SkillPackageError("write-file-changed");
    await directoryIdentity(anchor, parent.path, context, parent);
    confirmed = after;
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await file.close();
  } catch (close) {
    context.owner.capture(context.scope, {
      cause: failed
        ? new AggregateError([failure, close], "技能包写入及关闭未确认", { cause: failure })
        : close,
      confirmClose: () => file.close(),
    });
  }
  if (failed) throw failure;
  assertSkillRead(context);
  await assertWriteDirectories(anchor, path, context, [anchorIdentity, ...known]);
  await directoryIdentity(anchor, parent.path, context, parent);
  const actual = await skillPackagePath(anchor, path, context);
  const afterClose = await lstat(actual, { bigint: true });
  assertSkillRead(context);
  if (confirmed === undefined || !afterClose.isFile() || !sameFileMetadata(confirmed, afterClose))
    throw new SkillPackageError("write-file-changed-after-close");
}

/** Exclusive directory ownership and each wx file keep concurrently-created targets intact. */
export async function writeSkillPackageDirectoryNew(
  anchor: string,
  path: string,
  bundle: SkillBundle,
  context: SkillReadContext,
): Promise<SkillPackageDirectory> {
  if (makeSkillBundle(bundle.entries).version !== bundle.version)
    throw new SkillPackageError("draft-changed");
  const parent = await directoryIdentity(anchor, dirname(path), context);
  assertSkillRead(context);
  await mkdir(path, { mode: 0o700 });
  assertSkillRead(context);
  await directoryIdentity(anchor, parent.path, context, parent);
  const root = await directoryIdentity(anchor, path, context);
  const known = [await directoryIdentity(anchor, anchor, context), parent, root];
  for (const entry of bundle.entries) {
    const target = join(root.path, ...entry.path.split("/"));
    await assertWriteDirectories(anchor, target, context, known);
    if (entry.kind === "directory") {
      const parent = await directoryIdentity(anchor, dirname(target), context);
      assertSkillRead(context);
      await mkdir(target, { mode: 0o700 });
      assertSkillRead(context);
      await directoryIdentity(anchor, parent.path, context, parent);
      known.push(await directoryIdentity(anchor, target, context));
      await assertWriteDirectories(anchor, target, context, known);
    } else
      await writeSkillPackageFileNew(
        anchor,
        target,
        entry.content,
        entry.executable,
        context,
        known,
      );
  }
  for (const directory of known)
    await directoryIdentity(anchor, directory.path, context, directory);
  return directoryIdentity(anchor, root.path, context, root);
}
