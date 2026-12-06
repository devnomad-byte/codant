import { isDeepStrictEqual } from "node:util";

import { parse as parseTomlDocument, TomlDocument } from "@decimalturn/toml-patch";

import { parseUserConfig } from "./config.js";
import type { UserConfig } from "./config.js";
import { ConfigError } from "./types.js";

type Path = readonly (string | number)[];
type Entry = { path: Path; token: string };
type Inventory = { values: Map<string, Entry>; comments: string[] };

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

/** Apply only changes from the validated model, leaving original omitted defaults omitted. */
function applyChanges(
  original: unknown,
  before: unknown,
  after: unknown,
  path: Path,
  changed: Path[],
): unknown {
  if (isDeepStrictEqual(before, after)) return original;
  if (record(original) && record(before) && record(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const next = [...path, key];
      if (
        Object.hasOwn(before, key) &&
        Object.hasOwn(after, key) &&
        isDeepStrictEqual(before[key], after[key])
      )
        continue;
      if (!Object.hasOwn(after, key)) {
        if (!Reflect.deleteProperty(original, key))
          throw new Error("unable to remove target value");
        changed.push(next);
      } else {
        let value: unknown;
        if (Object.hasOwn(before, key))
          value = applyChanges(original[key], before[key], after[key], next, changed);
        else {
          changed.push(next);
          value = after[key];
        }
        Object.defineProperty(original, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return original;
  }
  changed.push(path);
  return after;
}

/** Inspect the pinned CST defensively; unknown shapes cannot authorize a rewrite. */
function inventory(document: TomlDocument): Inventory {
  const values = new Map<string, Entry>(),
    comments: string[] = [],
    tables = new Map<string, number>();
  const tablePath = (parts: readonly string[], appendArray: boolean): Path => {
    const result: (string | number)[] = [];
    for (const [index, part] of parts.entries()) {
      result.push(part);
      const name = JSON.stringify(result);
      if (appendArray && index === parts.length - 1) {
        const next = (tables.get(name) ?? -1) + 1;
        tables.set(name, next);
        result.push(next);
      } else {
        const current = tables.get(name);
        if (current !== undefined) result.push(current);
      }
    }
    return result;
  };
  const children = (node: Record<string, unknown>): unknown[] => {
    if (!Array.isArray(node.items)) throw new Error("invalid CST items");
    return node.items;
  };
  const key = (value: unknown): string[] => {
    if (
      !record(value) ||
      !Array.isArray(value.value) ||
      !value.value.every((part) => typeof part === "string")
    )
      throw new Error("invalid CST key");
    return value.value as string[];
  };
  function visit(value: unknown, scope: Path): void {
    if (!record(value) || typeof value.type !== "string") throw new Error("invalid CST node");
    switch (value.type) {
      case "Comment":
        if (typeof value.raw !== "string" || !value.raw.startsWith("#"))
          throw new Error("invalid comment");
        comments.push(JSON.stringify([scope, value.raw]));
        return;
      case "Table":
      case "TableArray": {
        if (!record(value.key)) throw new Error("invalid table key");
        const table = tablePath(key(value.key.item), value.type === "TableArray");
        for (const item of children(value)) visit(item, table);
        return;
      }
      case "KeyValue": {
        const path = [...scope, ...key(value.key)];
        visit(value.value, path);
        return;
      }
      case "InlineTable":
        for (const item of children(value)) visit(item, scope);
        return;
      case "InlineArray": {
        let index = 0;
        for (const child of children(value)) {
          if (!record(child) || child.type !== "InlineItem" || !record(child.item))
            throw new Error("invalid array item");
          if (child.item.type === "Comment") visit(child.item, scope);
          else visit(child.item, [...scope, index++]);
        }
        return;
      }
      case "InlineItem":
        visit(value.item, scope);
        return;
      case "String":
      case "Integer":
      case "Float":
      case "DateTime":
      case "Boolean": {
        const token = value.type === "Boolean" ? String(value.value) : value.raw;
        if (typeof token !== "string") throw new Error("invalid value token");
        const name = JSON.stringify(scope);
        if (values.has(name)) throw new Error("ambiguous CST path");
        values.set(name, { path: scope, token: value.type + ":" + token });
        return;
      }
      default:
        throw new Error("unknown CST node");
    }
  }
  const root: unknown = document.cst;
  if (!Array.isArray(root)) throw new Error("invalid CST root");
  for (const item of root) visit(item, []);
  return { values, comments: comments.sort() };
}

function affected(path: Path, changed: readonly Path[]): boolean {
  return changed.some(
    (prefix) => prefix.length <= path.length && prefix.every((part, index) => part === path[index]),
  );
}

/** Produce a checked edit without serializing unrelated user-owned TOML. */
export function prepareModelConfigText(raw: UserConfig, path: string, original: string): string {
  if (original.includes("\r\n") && /(?<!\r)\n/.test(original))
    throw new ConfigError("配置使用混合换行，暂不能安全保留原格式；原配置未修改");
  try {
    const baseline = parseUserConfig(original, path);
    const document = new TomlDocument(original);
    const old = inventory(document);
    const changed: Path[] = [];
    const target = applyChanges(parseTomlDocument(original) as unknown, baseline, raw, [], changed);
    document.patch(target);
    const candidate = document.toTomlString;
    const next = inventory(new TomlDocument(candidate));
    if (!isDeepStrictEqual(old.comments, next.comments)) throw new Error("comment changed");
    for (const [name, entry] of old.values) {
      if (!affected(entry.path, changed) && next.values.get(name)?.token !== entry.token)
        throw new Error("unrelated original value changed");
    }
    if (!isDeepStrictEqual(parseUserConfig(candidate, path), raw))
      throw new Error("candidate configuration differs");
    return candidate;
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("无法确认配置原文及注释安全保留；原配置未修改，请检查配置格式");
  }
}
