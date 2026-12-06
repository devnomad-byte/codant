import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { HuntArtifactCondition } from "../model/hunt-check-config.js";

import {
  huntAdapterPath,
  readHuntAdapterFile,
  recordHuntAdapterInput,
} from "./hunt-check-adapter-files.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { FrozenHuntCheck } from "./hunt-check-plan.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";

type HuntArtifactEntryKind = "absent" | "file" | "directory" | "symlink" | "other";

/** Evaluate a fixed condition on evidence supplied by the owning checker. */
export function matchesHuntArtifact(
  condition: HuntArtifactCondition,
  kind: HuntArtifactEntryKind,
  bytes?: Buffer,
): boolean {
  if (condition.kind === "absent") return kind === "absent";
  if (condition.kind === "exists")
    return kind !== "absent" && (condition.type === undefined || condition.type === kind);
  if (kind !== "file") return false;
  if (bytes === undefined) throw new Error("Artifact文件原字节未确认");
  if (condition.kind === "bytes") return bytes.equals(Buffer.from(condition.base64, "base64"));
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (condition.kind === "utf8") return text === condition.text;
  let value: unknown = JSON.parse(text);
  if (condition.pointer !== "") {
    for (const entry of condition.pointer.slice(1).split("/")) {
      const part = entry.replaceAll("~1", "/").replaceAll("~0", "~");
      if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return false;
      value = Reflect.get(value, part);
    }
  }
  const expected = condition.condition;
  if (expected.operator === "equals") return isDeepStrictEqual(value, expected.value);
  if (expected.operator === "contains")
    return typeof value === "string" && value.includes(expected.value);
  if (expected.value === "null") return value === null;
  if (expected.value === "array") return Array.isArray(value);
  if (expected.value === "object")
    return value !== null && typeof value === "object" && !Array.isArray(value);
  return typeof value === expected.value;
}

/** Non-JS projects use selected exact file/byte/text/JSON conditions, never producer-authored success JSON. */
export function checkHuntArtifact(
  check: FrozenHuntCheck,
  root: string,
  logicalRoot = root,
): HuntCheckFacts {
  if (check.definition.checker !== "artifact") throw new Error("Artifact adapter计划类型不匹配");
  const actualInputs = new Map<string, HuntAdapterInput>(),
    results: unknown[] = [],
    files = new Set<string>();
  let failed = 0;
  for (const condition of check.definition.conditions) {
    const path = huntAdapterPath(root, condition.path),
      logicalPath = huntAdapterPath(logicalRoot, condition.path);
    files.add(logicalPath);
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT" ||
        !("syscall" in error) ||
        error.syscall !== "lstat" ||
        !("path" in error) ||
        error.path !== path
      )
        throw error;
    }
    if (condition.kind === "absent") {
      // Check every extant parent; an outside link or failed parent inspection is not absence.
      let parent = dirname(path);
      while (parent !== root) {
        let entry: ReturnType<typeof lstatSync> | undefined;
        try {
          entry = lstatSync(parent);
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
            throw error;
        }
        if (
          entry !== undefined &&
          (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync.native(parent) !== parent)
        )
          throw new Error("Artifact缺失条件的父路径未确认");
        parent = dirname(parent);
      }
    }
    if (condition.kind === "exists" && stat?.isSymbolicLink())
      readlinkSync(path, { encoding: "buffer" });
    const actualType =
      stat === undefined
        ? "absent"
        : stat.isSymbolicLink()
          ? "symlink"
          : stat.isFile()
            ? "file"
            : stat.isDirectory()
              ? "directory"
              : "other";
    let bytes: Buffer | undefined;
    if (condition.kind !== "absent" && condition.kind !== "exists" && actualType === "file") {
      const read = readHuntAdapterFile(path, [root]);
      recordHuntAdapterInput(actualInputs, read.input);
      bytes = read.bytes;
    }
    const matches = matchesHuntArtifact(condition, actualType, bytes);
    if (!matches) failed++;
    results.push({ condition, path: logicalPath, passed: matches, actualType });
  }
  return {
    checker: "artifact",
    passed: failed === 0,
    actualFiles: [...files],
    actualInputs: [...actualInputs.values()],
    results,
    counts: {
      total: results.length,
      passed: results.length - failed,
      failed,
      skipped: 0,
      pending: 0,
    },
    ...(failed === 0 ? {} : { reason: "已选Artifact字节/文本/JSON/存在条件未满足" }),
  };
}
