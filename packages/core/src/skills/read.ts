import { createHash } from "node:crypto";
import { lstat, opendir, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { fileVersion, sameFileMetadata } from "../ant/file-version.js";
import { ToolReadFailure } from "../ant/tool-read.js";
import type { ToolReadOwner, ToolReadBudget } from "../ant/tool-read.js";
import { filesystemPathKey } from "../platform.js";
import type { SkillSource } from "./model.js";
import { parseSkillDocument } from "./parser.js";

export interface SkillReadContext {
  readonly owner: ToolReadOwner;
  readonly scope: object;
  readonly assertCurrent: () => void;
  /** Explicit consumers retain a bounded acquired result before original close confirmation. */
  readonly unconfirmedOutput?: (text: string, actualPath: string) => string;
}

export class SkillReadError extends Error {
  constructor(readonly code: string) {
    super(`技能读取失败：${code}`);
  }
}

/** Preserve the original execution/stop cause across resource confirmation. */
export class SkillReadInterruption extends Error {
  constructor(cause: unknown) {
    super("技能读取执行权失效", { cause });
  }
}

export function assertSkillRead(context: SkillReadContext): void {
  context.owner.assertSettled(context.scope);
  try {
    context.assertCurrent();
  } catch (cause) {
    throw new SkillReadInterruption(cause);
  }
}

/** Retain acquired bytes without replacing the original read or close failure. */
export function retainSkillReadFailure(
  context: SkillReadContext,
  cause: unknown,
  text: string,
  actualPath: string,
): { cause: unknown; output?: string } {
  try {
    const output = context.unconfirmedOutput?.(text, actualPath);
    return output === undefined ? { cause } : { cause, output };
  } catch (observer) {
    return {
      cause: new AggregateError([cause, observer], "技能读取及结果保留均未确认", { cause }),
    };
  }
}

async function checked<T>(context: SkillReadContext, action: () => Promise<T>): Promise<T> {
  assertSkillRead(context);
  const value = await action();
  assertSkillRead(context);
  return value;
}

function samePath(left: string, right: string): boolean {
  return filesystemPathKey(left) === filesystemPathKey(right);
}

function contains(root: string, target: string): boolean {
  const rel = relative(filesystemPathKey(root), filesystemPathKey(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** ENOENT from a dangling/escaping ancestor is not proof of an absent namespace. */
async function rootTarget(
  path: string,
  context: SkillReadContext,
  anchorRoot?: string,
): Promise<string> {
  try {
    return await checked(context, () => realpath(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
  let candidate = path;
  for (let count = 0; count < 128; count++) {
    try {
      await checked(context, () => lstat(candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (samePath(parent, candidate)) throw new SkillReadError("changed");
      candidate = parent;
      continue;
    }
    let target: string;
    try {
      target = await checked(context, () => realpath(candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      throw new SkillReadError("boundary");
    }
    if (anchorRoot !== undefined && !samePath(anchorRoot, target) && !contains(anchorRoot, target))
      throw new SkillReadError("boundary");
    if (samePath(candidate, path)) throw new SkillReadError("changed");
    throw new SkillReadError("missing");
  }
  throw new SkillReadError("root-limit");
}

async function roots(namespacePath: string, anchorPath: string, context: SkillReadContext) {
  anchorPath = resolve(anchorPath);
  namespacePath = resolve(namespacePath);
  if (!contains(anchorPath, namespacePath)) throw new SkillReadError("boundary");
  const anchorRoot = await rootTarget(anchorPath, context);
  const namespaceRoot = await rootTarget(namespacePath, context, anchorRoot);
  if (!contains(anchorRoot, namespaceRoot)) throw new SkillReadError("boundary");
  return { anchorPath, anchorRoot, namespaceRoot };
}

/** One manually closed directory; the extra entry proves an incomplete namespace. */
export async function readSkillNames(
  namespacePath: string,
  anchorPath: string,
  context: SkillReadContext,
): Promise<{ names: string[]; enumerated: boolean }> {
  const boundary = await roots(namespacePath, anchorPath, context);
  const before = await checked(context, () => stat(boundary.namespaceRoot, { bigint: true }));
  if (!before.isDirectory()) throw new SkillReadError("not-directory");
  assertSkillRead(context);
  const directory = await opendir(boundary.namespaceRoot, { bufferSize: 32 });
  const names: string[] = [];
  let enumerated = false;
  let failed = false;
  let failure: unknown;
  try {
    assertSkillRead(context);
    for (let count = 0; count <= 256; count++) {
      const entry = await checked(context, () => directory.read());
      if (entry === null) {
        enumerated = true;
        break;
      }
      if (count === 256) break;
      if ((entry.isDirectory() || entry.isSymbolicLink()) && !/^[._]/.test(entry.name))
        names.push(entry.name);
    }
    const after = await checked(context, () => stat(boundary.namespaceRoot, { bigint: true }));
    const current = await roots(namespacePath, anchorPath, context);
    if (
      !samePath(current.namespaceRoot, boundary.namespaceRoot) ||
      !samePath(current.anchorRoot, boundary.anchorRoot)
    )
      throw new SkillReadError("changed");
    if (!sameFileMetadata(before, after)) enumerated = false;
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await directory.close();
  } catch (close) {
    const cause = failed
      ? new AggregateError([failure, close], "技能目录读取及关闭未确认", {
          cause: failure,
        })
      : close;
    context.owner.capture(context.scope, {
      cause,
      confirmClose: () => directory.close(),
    });
  }
  if (failed) throw failure;
  assertSkillRead(context);
  return { names: names.sort(), enumerated };
}

async function inspect(path: string, anchorPath: string, context: SkillReadContext) {
  path = resolve(path);
  const boundary = await roots(dirname(dirname(path)), anchorPath, context);
  const skillRoot = await checked(context, () => realpath(dirname(path)));
  const target = await checked(context, () => realpath(path));
  if (!contains(boundary.namespaceRoot, skillRoot) || !contains(skillRoot, target))
    throw new SkillReadError("boundary");
  const info = await checked(context, () => stat(target, { bigint: true }));
  if (!info.isFile()) throw new SkillReadError("not-file");
  if (info.size > 256n * 1024n) throw new SkillReadError("input-limit");
  return { ...boundary, skillRoot, path: target, info };
}

/** Progressive metadata and complete body reads share identity, budgets and original close. */
export async function readSkillDocument(
  path: string,
  anchorPath: string,
  context: SkillReadContext,
  budget: ToolReadBudget,
  metadataOnly: boolean,
  expected?: SkillSource,
): Promise<{ text: string; source: SkillSource }> {
  const before = await inspect(path, anchorPath, context);
  if (
    expected !== undefined &&
    (!sameFileMetadata(before.info, expected.version) ||
      !(["anchorRoot", "namespaceRoot", "skillRoot", "path"] as const).every((key) =>
        samePath(before[key], expected[key]),
      ))
  )
    throw new SkillReadError("changed");
  assertSkillRead(context);
  const file = await open(before.path, "r");
  let result: { text: string; source: SkillSource } | undefined;
  let observedText = "";
  let failed = false;
  let failure: unknown;
  try {
    const info = await checked(context, () => file.stat({ bigint: true }));
    if (!info.isFile() || !sameFileMetadata(before.info, info)) throw new SkillReadError("changed");
    const buffer = Buffer.alloc(8192);
    const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
    const hash = createHash("sha256");
    const prefixHash = createHash("sha256");
    let used = 0;
    let text = "";
    while (used < Number(info.size)) {
      if (budget.remainingBytes <= 0) throw new SkillReadError("discovery-budget");
      const length = Math.min(buffer.length, Number(info.size) - used, budget.remainingBytes);
      const { bytesRead } = await checked(context, () => file.read(buffer, 0, length, null));
      if (bytesRead === 0) throw new SkillReadError("changed");
      const bytes = buffer.subarray(0, bytesRead);
      hash.update(bytes);
      if (expected !== undefined && used < expected.version.bytes)
        prefixHash.update(bytes.subarray(0, Math.min(bytesRead, expected.version.bytes - used)));
      used += bytesRead;
      budget.remainingBytes -= bytesRead;
      text += decoder.decode(bytes, { stream: true });
      observedText = text;
      if (metadataOnly && used < Number(info.size)) {
        const newline = text.lastIndexOf("\n");
        if (newline >= 0) {
          const probe = parseSkillDocument(text.slice(0, newline + 1));
          if (probe.ok || probe.issue.code !== "unclosed-header") break;
        }
      }
    }
    if (used === Number(info.size)) text += decoder.decode();
    if (!metadataOnly && used !== Number(info.size)) throw new SkillReadError("incomplete");
    if (
      expected !== undefined &&
      (used < expected.version.bytes || prefixHash.digest("hex") !== expected.version.digest)
    )
      throw new SkillReadError("changed");
    const after = await checked(context, () => file.stat({ bigint: true }));
    const current = await inspect(path, anchorPath, context);
    if (
      !sameFileMetadata(info, after) ||
      !sameFileMetadata(info, current.info) ||
      !(["anchorRoot", "namespaceRoot", "skillRoot", "path"] as const).every((key) =>
        samePath(before[key], current[key]),
      )
    )
      throw new SkillReadError("changed");
    result = {
      text,
      source: {
        anchorPath: before.anchorPath,
        anchorRoot: before.anchorRoot,
        namespaceRoot: before.namespaceRoot,
        skillRoot: before.skillRoot,
        path: before.path,
        version: fileVersion(after, used, hash.digest("hex")),
      },
    };
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await file.close();
  } catch (close) {
    const cause: unknown = failed
      ? new AggregateError([failure, close], "技能文件读取及关闭未确认", {
          cause: failure,
        })
      : close;
    const retained = retainSkillReadFailure(context, cause, observedText, before.path);
    context.owner.capture(
      context.scope,
      { cause: retained.cause, confirmClose: () => file.close() },
      retained.output,
    );
  }
  if (failed) {
    if (context.unconfirmedOutput === undefined) throw failure;
    const retained = retainSkillReadFailure(context, failure, observedText, before.path);
    throw new ToolReadFailure(retained.cause, undefined, retained.output);
  }
  assertSkillRead(context);
  if (result === undefined) throw new ToolReadFailure(new Error("技能读取无结果"));
  return result;
}
