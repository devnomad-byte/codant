import { createHash } from "node:crypto";

import { parseSkillDocument } from "./parser.js";
import type { SkillDocumentResult } from "./parser.js";

export const SKILL_PACKAGE_LIMITS = Object.freeze({
  entries: 256,
  depth: 8,
  pathBytes: 1024,
  fileBytes: 1024 * 1024,
  totalBytes: 4 * 1024 * 1024,
});

export type SkillPackageEntry =
  | { readonly kind: "directory"; readonly path: string }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly content: Buffer;
      readonly executable: boolean;
    };

export interface SkillBundle {
  readonly entries: readonly SkillPackageEntry[];
  readonly version: string;
  readonly bytes: number;
}

/** A category only: errors never interpolate asset contents or network credentials. */
export class SkillPackageError extends Error {
  constructor(readonly code: string) {
    super(`技能包未确认：${code}`);
    this.name = "SkillPackageError";
  }
}

export function validSkillName(name: string): boolean {
  return name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

/** One portable spelling rejects names that change meaning on another supported OS. */
export function validSkillPackagePath(path: string): boolean {
  if (
    !path ||
    Buffer.byteLength(path) > SKILL_PACKAGE_LIMITS.pathBytes ||
    /[\p{Cc}\p{Cs}\\:<>"|?*]/u.test(path) ||
    path.normalize("NFC") !== path
  )
    return false;
  const parts = path.split("/");
  return (
    parts.length <= SKILL_PACKAGE_LIMITS.depth &&
    parts.every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        !/[ .]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
    )
  );
}

export function skillAssetDigest(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Complete paths, empty directories, bytes and executable bits participate in the version. */
export function makeSkillBundle(input: readonly SkillPackageEntry[]): SkillBundle {
  if (input.length === 0 || input.length > SKILL_PACKAGE_LIMITS.entries)
    throw new SkillPackageError("entry-limit");
  const entries: SkillPackageEntry[] = [];
  const kinds = new Map<string, SkillPackageEntry["kind"]>();
  const spellings = new Set<string>();
  let bytes = 0;
  for (const entry of input) {
    if (entry.kind !== "directory" && entry.kind !== "file")
      throw new SkillPackageError("invalid-entry");
    if (!validSkillPackagePath(entry.path)) throw new SkillPackageError("invalid-path");
    const spelling = entry.path.toLowerCase();
    if (spellings.has(spelling)) throw new SkillPackageError("path-collision");
    spellings.add(spelling);
    kinds.set(entry.path, entry.kind);
    if (entry.kind === "directory") {
      entries.push(Object.freeze({ kind: "directory", path: entry.path }));
      continue;
    }
    if (!Buffer.isBuffer(entry.content) || typeof entry.executable !== "boolean")
      throw new SkillPackageError("invalid-file");
    if (entry.content.length > SKILL_PACKAGE_LIMITS.fileBytes)
      throw new SkillPackageError("file-limit");
    bytes += entry.content.length;
    if (bytes > SKILL_PACKAGE_LIMITS.totalBytes) throw new SkillPackageError("package-limit");
    entries.push(
      Object.freeze({
        kind: "file",
        path: entry.path,
        content: Buffer.from(entry.content),
        executable: entry.executable,
      }),
    );
  }
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let end = 1; end < parts.length; end++)
      if (kinds.get(parts.slice(0, end).join("/")) !== "directory")
        throw new SkillPackageError("missing-or-conflicting-parent");
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = entries.map((entry) =>
    entry.kind === "directory"
      ? [entry.path, "directory"]
      : [
          entry.path,
          "file",
          entry.content.length,
          skillAssetDigest(entry.content),
          entry.executable,
        ],
  );
  const version = createHash("sha256")
    .update("codant-skill-bundle-v1\0")
    .update(JSON.stringify(manifest))
    .digest("hex");
  return Object.freeze({ entries: Object.freeze(entries), version, bytes });
}

export function skillBundleDocument(bundle: SkillBundle): SkillDocumentResult {
  const document = bundle.entries.find((entry) => entry.path === "SKILL.md");
  if (document?.kind !== "file")
    return { ok: false, issue: { code: "missing-document", message: "完整包缺少SKILL.md。" } };
  if (document.content.length > 256 * 1024)
    return { ok: false, issue: { code: "input-limit", message: "SKILL.md超过256KiB。" } };
  let text: string;
  try {
    text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(document.content);
  } catch {
    return { ok: false, issue: { code: "utf8", message: "SKILL.md不是完整UTF8文本。" } };
  }
  const parsed = parseSkillDocument(text);
  if (parsed.ok && parsed.value.body.trim() === "")
    return { ok: false, issue: { code: "empty-body", message: "SKILL.md缺少技能指引正文。" } };
  return parsed;
}

/** Explicit update replaces named files while retaining every unmentioned old resource. */
export function mergeSkillBundle(old: SkillBundle, incoming: SkillBundle): SkillBundle {
  const combined = new Map(old.entries.map((entry) => [entry.path, entry]));
  for (const entry of incoming.entries) {
    const previous = combined.get(entry.path);
    if (previous !== undefined && previous.kind !== entry.kind)
      throw new SkillPackageError("update-type-collision");
    combined.set(entry.path, entry);
  }
  return makeSkillBundle([...combined.values()]);
}
