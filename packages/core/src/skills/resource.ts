import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";

import { fileVersion, sameFileMetadata } from "../ant/file-version.js";
import type { FileVersion } from "../ant/file-version.js";
import { ToolReadFailure } from "../ant/tool-read.js";
import type { ToolReadBudget } from "../ant/tool-read.js";
import { filesystemPathKey } from "../platform.js";
import type { SkillRecord, SkillSource } from "./model.js";
import {
  assertSkillRead,
  readSkillDocument,
  retainSkillReadFailure,
  SkillReadError,
} from "./read.js";
import type { SkillReadContext } from "./read.js";

export interface SkillResourceContent {
  readonly text: string;
  readonly version: FileVersion;
}

/** Slash-relative host resource paths; drive-relative and cross-platform absolutes never pass. */
export function validSkillResourcePath(path: string): boolean {
  return (
    path.length > 0 &&
    Buffer.byteLength(path) <= 4096 &&
    !/[\0\\:]/.test(path) &&
    !posix.isAbsolute(path) &&
    !win32.isAbsolute(path) &&
    path.split("/").length <= 64 &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function samePath(left: string, right: string): boolean {
  return filesystemPathKey(left) === filesystemPathKey(right);
}

function contains(root: string, target: string): boolean {
  const path = relative(filesystemPathKey(root), filesystemPathKey(target));
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function checked<T>(context: SkillReadContext, action: () => Promise<T>): Promise<T> {
  assertSkillRead(context);
  const result = await action();
  assertSkillRead(context);
  return result;
}

async function inspect(
  skill: SkillRecord,
  source: SkillSource,
  resource: string,
  context: SkillReadContext,
) {
  const anchor = await checked(context, () => realpath(source.anchorPath));
  const namespace = await checked(context, () => realpath(dirname(dirname(skill.bodyPath))));
  const root = await checked(context, () => realpath(dirname(skill.bodyPath)));
  const document = await checked(context, () => realpath(skill.bodyPath));
  if (
    !samePath(anchor, source.anchorRoot) ||
    !samePath(namespace, source.namespaceRoot) ||
    !samePath(root, source.skillRoot) ||
    !samePath(document, source.path)
  )
    throw new SkillReadError("changed");
  const logical = resolve(root, resource);
  if (!contains(root, logical)) throw new SkillReadError("boundary");
  const target = await checked(context, () => realpath(logical));
  if (!contains(root, target)) throw new SkillReadError("boundary");
  const info = await checked(context, () => stat(target, { bigint: true }));
  if (!info.isFile()) throw new SkillReadError("not-file");
  if (info.size > 256n * 1024n) throw new SkillReadError("input-limit");
  return { target, info };
}

/** The body's complete identity binds the relative root before and after resource IO. */
export async function readSkillResource(
  skill: SkillRecord,
  source: SkillSource,
  resource: string,
  context: SkillReadContext,
  budget: ToolReadBudget,
): Promise<SkillResourceContent> {
  if (!validSkillResourcePath(resource) || resource === "SKILL.md")
    throw new SkillReadError("invalid-resource-path");
  await readSkillDocument(skill.bodyPath, source.anchorPath, context, budget, false, source);
  const before = await inspect(skill, source, resource, context);
  assertSkillRead(context);
  const file = await open(before.target, "r");
  let result: SkillResourceContent | undefined;
  let observedText = "";
  let failed = false;
  let failure: unknown;
  try {
    const first = await checked(context, () => file.stat({ bigint: true }));
    if (!first.isFile() || !sameFileMetadata(before.info, first))
      throw new SkillReadError("changed");
    const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(8192);
    let used = 0;
    while (used < Number(first.size)) {
      if (budget.remainingBytes <= 0) throw new SkillReadError("read-budget");
      const length = Math.min(buffer.length, Number(first.size) - used, budget.remainingBytes);
      const { bytesRead } = await checked(context, () => file.read(buffer, 0, length, null));
      if (bytesRead === 0) throw new SkillReadError("changed");
      budget.remainingBytes -= bytesRead;
      used += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      observedText += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
    }
    observedText += decoder.decode();
    if (observedText.includes("\0")) throw new SkillReadError("binary-resource");
    const after = await checked(context, () => file.stat({ bigint: true }));
    const current = await inspect(skill, source, resource, context);
    if (
      !sameFileMetadata(first, after) ||
      !sameFileMetadata(first, current.info) ||
      !samePath(before.target, current.target)
    )
      throw new SkillReadError("changed");
    result = { text: observedText, version: fileVersion(after, used, hash.digest("hex")) };
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await file.close();
  } catch (close) {
    const cause: unknown = failed
      ? new AggregateError([failure, close], "技能资源读取及关闭未确认", { cause: failure })
      : close;
    const retained = retainSkillReadFailure(context, cause, observedText, before.target);
    context.owner.capture(
      context.scope,
      { cause: retained.cause, confirmClose: () => file.close() },
      retained.output,
    );
  }
  if (failed) {
    const retained = retainSkillReadFailure(context, failure, observedText, before.target);
    throw new ToolReadFailure(retained.cause, undefined, retained.output);
  }
  try {
    assertSkillRead(context);
    if (result === undefined) throw new ToolReadFailure(new Error("技能资源读取无结果"));
    await readSkillDocument(skill.bodyPath, source.anchorPath, context, budget, false, source);
    assertSkillRead(context);
    return result;
  } catch (failure) {
    const retained = retainSkillReadFailure(context, failure, observedText, before.target);
    throw new ToolReadFailure(
      retained.cause,
      failure instanceof ToolReadFailure ? failure.confirmClose : undefined,
      retained.output,
    );
  }
}
