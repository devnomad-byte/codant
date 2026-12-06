import { lstatSync, realpathSync, statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";

export interface WriteRoot {
  readonly path: string;
  readonly physical: string;
  readonly key: string;
  readonly entity: string | undefined;
}

export interface WriteTarget {
  /** Original logical spelling is retained to detect later alias redirection. */
  readonly path: string;
  readonly aliases: readonly string[];
  readonly physical: string;
  readonly key: string;
  /** Entity and missing-name candidates are collision evidence, never authorization. */
  readonly entities: readonly string[];
  readonly candidates: readonly string[];
  readonly missing: boolean;
  readonly unknownEntity: boolean;
}

/** Short-lived observation for one patch plan; not a persistent workspace identity. */
export interface PatchAncestorWitness {
  readonly path: string;
  readonly key: string;
  readonly state: "known" | "unknown";
  readonly entity: string | undefined;
}

export interface WriteDomain {
  readonly root: WriteRoot;
  readonly kind: "read-only" | "files" | "workspace";
  readonly targets: readonly WriteTarget[];
}

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function within(root: string, target: string): boolean {
  const child = relative(root, target);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function entityOf(info: BigIntStats): string | undefined {
  return info.dev >= 0n && info.ino > 0n ? `inode:${info.dev}:${info.ino}` : undefined;
}

function validPath(path: string): void {
  if (!path.trim() || path.includes("\0")) throw new Error("文件声明路径为空或含无效字符");
}

/** Only a proven absent segment may be reconstructed from an existing real directory. */
function physicalPath(path: string): { physical: string; ancestor: string; tail: string[] } {
  let probe = resolve(path);
  const tail: string[] = [];
  for (;;) {
    let physical: string;
    try {
      physical = realpathSync(probe);
    } catch (error) {
      if (!absent(error)) throw error;
      try {
        lstatSync(probe, { bigint: true });
      } catch (linkError) {
        if (!absent(linkError)) throw linkError;
        const parent = dirname(probe);
        if (parent === probe) throw error;
        tail.unshift(basename(probe));
        probe = parent;
        continue;
      }
      throw new Error("已存在路径的真实目标不可确认，不能作为新增文件声明");
    }
    if (tail.length > 0 && !statSync(physical, { bigint: true }).isDirectory())
      throw new Error("新增文件的真实祖先不是目录");
    return { physical: resolve(physical, ...tail), ancestor: physical, tail };
  }
}

export function captureWriteRoot(workspaceRoot: string): WriteRoot {
  validPath(workspaceRoot);
  const path = resolve(workspaceRoot);
  const physical = realpathSync(path);
  const info = statSync(physical, { bigint: true });
  if (!info.isDirectory()) throw new Error("文件声明工作区不是实际目录");
  return Object.freeze({
    path,
    physical,
    key: filesystemPathKey(physical),
    entity: entityOf(info),
  });
}

function currentRoot(original: WriteRoot): WriteRoot {
  const current = captureWriteRoot(original.path);
  if (
    current.key !== original.key ||
    (original.entity !== undefined && current.entity !== original.entity)
  )
    throw new Error("文件声明工作区的真实根已变化");
  return current;
}

function targetAt(root: WriteRoot, input: string): WriteTarget {
  validPath(input);
  const path = resolve(root.path, input);
  if (!within(root.path, path)) throw new Error("文件声明目标越出逻辑工作区");
  const found = physicalPath(path);
  if (!within(root.physical, found.physical)) throw new Error("文件声明的真实目标越出逻辑工作区");
  const missing = found.tail.length > 0;
  let entity: string | undefined;
  let sharedEntity = false;
  if (!missing) {
    const info = statSync(found.physical, { bigint: true });
    if (!info.isFile()) throw new Error("文件声明须是确切文件目标，不能声明目录或特殊文件");
    entity = entityOf(info);
    // Directory identity cannot prove an external hard-link alias is disjoint.
    sharedEntity = info.nlink !== 1n;
  }
  const ancestor = missing ? found.ancestor : dirname(found.physical);
  const parent = statSync(ancestor, { bigint: true });
  if (!parent.isDirectory()) throw new Error("文件声明的真实父目标不是目录");
  const parentEntity = entityOf(parent);
  const tail = missing ? found.tail : [basename(found.physical)];
  // This folded spelling only matches an unresolved future name; exact keys retain case.
  const suffix = tail.join("/").toLowerCase();
  const candidates = Object.freeze([
    `future-path:${JSON.stringify([filesystemPathKey(ancestor), suffix])}`,
    ...(parentEntity === undefined
      ? []
      : [`future-parent:${JSON.stringify([parentEntity, suffix])}`]),
  ]);
  return Object.freeze({
    path,
    aliases: Object.freeze([path]),
    physical: found.physical,
    key: filesystemPathKey(found.physical),
    entities: Object.freeze(entity === undefined ? [] : [entity]),
    candidates,
    missing,
    unknownEntity: missing ? parentEntity === undefined : entity === undefined || sharedEntity,
  });
}

/** Existing normalization consumers gain the same strict target and platform rules. */
export function captureWriteTarget(workspaceRoot: string, path: string): WriteTarget {
  return targetAt(captureWriteRoot(workspaceRoot), path);
}

function writableAt(root: WriteRoot, input: string): WriteTarget {
  const target = targetAt(root, input);
  try {
    if (lstatSync(target.path, { bigint: true }).isSymbolicLink())
      throw new Error(
        `不能替换最后一段符号链接；请使用执行根内真实目标 ${JSON.stringify(relative(root.physical, target.physical))}，该确切目标仍须满足原文件声明`,
      );
  } catch (error) {
    if (!absent(error)) throw error;
    if (!target.missing) throw new Error("写入目标在校验期间消失，未继续写入");
  }
  return target;
}

/** Business file leaves only; backup/root directories keep their existing action fencing. */
export function captureWritableTargets(
  root: WriteRoot,
  paths: readonly string[],
): readonly WriteTarget[] {
  const current = currentRoot(root);
  return Object.freeze(paths.map((path) => writableAt(current, path)));
}

/** Cross-check the same nearest existing ancestor observed with the original target. */
export function capturePatchAncestor(root: WriteRoot, target: WriteTarget): PatchAncestorWitness {
  currentRoot(root);
  const found = physicalPath(target.path);
  const missing = found.tail.length > 0;
  if (missing !== target.missing || filesystemPathKey(found.physical) !== target.key)
    throw new Error("补丁原 root/target 身份或原缺失条件已变化，未继续提交");
  const ancestor = missing ? found.ancestor : dirname(found.physical);
  const suffix = (missing ? found.tail : [basename(found.physical)]).join("/").toLowerCase();
  const key = filesystemPathKey(ancestor);
  const pathCandidate = `future-path:${JSON.stringify([key, suffix])}`;
  if (!target.candidates.includes(pathCandidate))
    throw new Error("补丁原 root/target 身份或原缺失条件已变化，未继续提交");
  const info = statSync(ancestor, { bigint: true });
  if (!info.isDirectory()) throw new Error("文件声明的真实父目标不是目录");
  const entity = entityOf(info);
  const originalParent = target.candidates.find((candidate) =>
    candidate.startsWith("future-parent:"),
  );
  if (
    originalParent !== undefined &&
    (entity === undefined || originalParent !== `future-parent:${JSON.stringify([entity, suffix])}`)
  )
    throw new Error("补丁原 root/target 身份或原缺失条件已变化，未继续提交");
  return Object.freeze({
    path: ancestor,
    key,
    state: originalParent === undefined ? "unknown" : "known",
    entity: originalParent === undefined ? undefined : entity,
  });
}

/** A known witness detects observed replacement; it is not an OS-level atomic guard. */
export function assertPatchAncestor(witness: PatchAncestorWitness): void {
  if (witness.state === "unknown") return;
  try {
    const current = realpathSync(witness.path);
    const info = statSync(current, { bigint: true });
    if (
      filesystemPathKey(current) !== witness.key ||
      !info.isDirectory() ||
      witness.entity === undefined ||
      entityOf(info) !== witness.entity
    )
      throw new Error("原祖先身份变化");
  } catch (cause) {
    throw new Error("补丁原 root/target 身份或原缺失条件已变化，未继续提交", { cause });
  }
}

/** The accepted declaration is immutable; a scout's file list remains a read hint. */
export function createWriteDomain(
  workspaceRoot: string,
  files: readonly string[],
  caste: "worker" | "scout",
): WriteDomain {
  if (caste !== "worker" && caste !== "scout") throw new Error("文件声明蚁种无效");
  if (
    files.length > 128 ||
    files.some((path) => Buffer.byteLength(path, "utf8") > 4096) ||
    files.reduce((total, path) => total + Buffer.byteLength(path, "utf8"), 0) > 32768
  )
    throw new Error("文件声明超过128项、单项4KiB或总量32KiB");
  const root = captureWriteRoot(workspaceRoot);
  const targets = files.map((path) => targetAt(root, path));
  currentRoot(root);
  const unique = new Map<string, WriteTarget>();
  for (const target of targets) {
    const previous = unique.get(target.key);
    unique.set(
      target.key,
      previous === undefined
        ? target
        : Object.freeze({
            ...previous,
            aliases: Object.freeze([...new Set([...previous.aliases, ...target.aliases])]),
            entities: Object.freeze([...new Set([...previous.entities, ...target.entities])]),
            candidates: Object.freeze([...new Set([...previous.candidates, ...target.candidates])]),
            unknownEntity: previous.unknownEntity || target.unknownEntity,
          }),
    );
  }
  return Object.freeze({
    root,
    kind: caste === "scout" ? "read-only" : files.length === 0 ? "workspace" : "files",
    targets: Object.freeze(caste === "scout" ? [] : [...unique.values()]),
  });
}

/** Refresh collision evidence without following changed aliases or freezing an old inode. */
export function refreshWriteDomain(domain: WriteDomain): readonly WriteTarget[] {
  const root = currentRoot(domain.root);
  return Object.freeze(
    domain.targets.map((original) => {
      const current = original.aliases.map((path) => targetAt(root, path));
      if (current.some((target) => target.key !== original.key))
        throw new Error("文件声明别名的真实目标已变化");
      const primary = current[0];
      if (primary === undefined) throw new Error("原确切声明缺少路径来源");
      return Object.freeze({
        ...primary,
        aliases: original.aliases,
        entities: Object.freeze([...new Set(current.flatMap((target) => target.entities))]),
        candidates: Object.freeze([...new Set(current.flatMap((target) => target.candidates))]),
        unknownEntity: current.some((target) => target.unknownEntity),
      });
    }),
  );
}

/** Actual IO must remain inside its captured execution root before mapping to the main root. */
export function resolveWriteTargets(
  domain: WriteDomain,
  executionRoot: WriteRoot,
  paths: readonly string[],
): readonly WriteTarget[] {
  if (domain.kind === "read-only" && paths.length > 0)
    throw new Error("侦察蚁的声明只读，不能写入文件");
  const logical = currentRoot(domain.root);
  const execution = currentRoot(executionRoot);
  if (domain.kind === "files") refreshWriteDomain(domain);
  const authorized = new Set(domain.targets.map((target) => target.key));
  const targets = paths.map((input) => {
    validPath(input);
    const path = resolve(execution.path, input);
    if (!within(execution.path, path)) throw new Error("写入目标越出实际执行工作区");
    const actual = writableAt(execution, path);
    const mapped = resolve(logical.physical, relative(execution.physical, actual.physical));
    // Use the trusted logical spelling even when its root itself is an alias.
    const target = targetAt(logical, resolve(logical.path, relative(logical.physical, mapped)));
    if (domain.kind === "files" && !authorized.has(target.key))
      throw new Error("写入目标不在原子任务的确切文件声明中");
    return Object.freeze({
      ...target,
      entities: Object.freeze([...new Set([...target.entities, ...actual.entities])]),
      unknownEntity: target.unknownEntity || actual.unknownEntity,
    });
  });
  const unique = new Map<string, WriteTarget>();
  for (const target of targets) {
    const previous = unique.get(target.key);
    unique.set(
      target.key,
      previous === undefined
        ? target
        : Object.freeze({
            ...previous,
            aliases: Object.freeze([...new Set([...previous.aliases, ...target.aliases])]),
            entities: Object.freeze([...new Set([...previous.entities, ...target.entities])]),
            candidates: Object.freeze([...new Set([...previous.candidates, ...target.candidates])]),
            unknownEntity: previous.unknownEntity || target.unknownEntity,
          }),
    );
  }
  return Object.freeze([...unique.values()]);
}
