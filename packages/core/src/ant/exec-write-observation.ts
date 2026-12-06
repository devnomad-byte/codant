import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { filesystemPathKey } from "../platform.js";
import { assertHuntCheckVersion, HuntCheckFiles } from "./hunt-check-files.js";
import type { HuntCheckInput } from "./hunt-check-files.js";
import type { TaskWriteReview } from "./task-change-query.js";
import type { ToolReadOwner } from "./tool-read.js";
import { captureWriteRoot, captureWriteTarget } from "./write-domain.js";

/** Compare the original recorded file outputs at the time of observation. */
export async function observeExecWrites(input: {
  workspaceRoot: string;
  files: TaskWriteReview["files"];
  signal: AbortSignal;
  assertWorkspaceCurrent: () => void;
  readResources: ToolReadOwner;
  owner: object;
  readonly contentPaths?: ReadonlySet<string>;
}): Promise<{
  matches: boolean;
  sha256: string;
  inputs: ReadonlyMap<string, { kind: "file" | "absent"; bytes?: Buffer }>;
  assertVersions: () => void;
}> {
  const assertCurrent = (): void => {
    input.signal.throwIfAborted();
    input.assertWorkspaceCurrent();
  };
  assertCurrent();
  const root = captureWriteRoot(input.workspaceRoot).physical;
  const rootKey = filesystemPathKey(root);
  const captureTarget = (path: string) => {
    const target = captureWriteTarget(root, path);
    if (filesystemPathKey(target.path) !== target.key || target.unknownEntity)
      throw new Error("原成果路径的直接文件或缺失来源未确认。");
    for (let current = target.path; filesystemPathKey(current) !== rootKey;) {
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error("原成果路径中出现链接，未读取当前文件。");
      const parent = dirname(current);
      if (parent === current) throw new Error("原成果路径未确认位于实际工作区内。");
      current = parent;
    }
    return target;
  };
  const reader = new HuntCheckFiles({
    signal: input.signal,
    assertCurrent,
    // The original Session awaits this observation and its close directly.
    progress: () => undefined,
  });
  const digest = createHash("sha256");
  let matches = true;
  const inputs = new Map<string, { kind: "file" | "absent"; bytes?: Buffer }>();
  const observedVersions = new Map<
    string,
    { target: ReturnType<typeof captureTarget>; fact: HuntCheckInput }
  >();
  let failed = false;
  let primary: unknown;
  try {
    for (const file of input.files) {
      assertCurrent();
      const before = captureTarget(file.path);
      const captured =
        (file.after !== null && !before.missing) ||
        (input.contentPaths !== undefined && file.after === null && before.missing)
          ? await reader.capture(
              before.physical,
              input.contentPaths?.has(file.path) === true ? file.after?.bytes : undefined,
              input.contentPaths?.has(file.path) === true,
            )
          : undefined;
      const observed = captured?.fact;
      assertCurrent();
      const after = captureTarget(file.path);
      if (!isDeepStrictEqual(before, after))
        throw new Error("原成果路径实体在核对期间改变，未确认此次读取。");
      const equal =
        file.after === null
          ? before.missing
          : observed?.kind === "file" &&
            observed.bytes === file.after.bytes &&
            observed.sha256 === file.after.sha256;
      matches &&= equal;
      if (equal && input.contentPaths !== undefined && observed !== undefined) {
        if (observed.kind !== "file" && observed.kind !== "absent")
          throw new Error("原检查成果实体不是直接文件或已确认缺失。");
        inputs.set(file.path, {
          kind: observed.kind,
          ...(captured?.bytes === undefined ? {} : { bytes: captured.bytes }),
        });
        observedVersions.set(file.path, { target: before, fact: observed });
      }
      digest.update(
        JSON.stringify({
          path: file.path,
          missing: before.missing,
          version: observed?.version ?? null,
          bytes: observed?.bytes ?? null,
          sha256: observed?.sha256 ?? null,
        }) + "\n",
      );
    }
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    const closing = reader.finish();
    try {
      await closing;
    } catch (error) {
      input.readResources.capture(input.owner, {
        cause: failed
          ? new AggregateError([primary, error], "原成果核对及读取资源关闭未确认。", {
              cause: primary,
            })
          : error,
        confirmClose: () => closing,
      });
    }
  }
  assertCurrent();
  return {
    matches,
    sha256: digest.digest("hex"),
    inputs,
    assertVersions: () => {
      assertCurrent();
      if (!matches || observedVersions.size !== input.files.length)
        throw new Error("原成果版本未完整核对。");
      for (const [path, { target, fact }] of observedVersions) {
        if (!isDeepStrictEqual(target, captureTarget(path)))
          throw new Error("原检查成果路径实体已变化。");
        assertHuntCheckVersion(fact);
      }
    },
  };
}
