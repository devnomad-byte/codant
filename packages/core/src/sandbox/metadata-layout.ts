/** Unix metadata protection, captured from the original project and Snapshot issuer. */
import {
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HuntExecutionRoot } from "../ant/hunt-execution-types.js";
import type { HuntCandidateCheckRoot } from "../ant/hunt-merge-candidate.js";
import { HuntCheckExecution } from "../ant/hunt-check-execution.js";
import { OriginalNativeFd } from "./linux-network-artifact.js";

export type SandboxExecutionScope = Readonly<{
  root: HuntExecutionRoot | HuntCandidateCheckRoot;
  checker?: HuntCheckExecution;
  assert(): void;
}>;
type Captured = { path: string; identity: string | null; parent?: string };
const identity = (s: Stats): string =>
  `${s.dev}:${s.ino}:${s.mode}:${s.nlink}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const inode = (s: Stats): string => `${s.dev}:${s.ino}:${s.mode}`;
const missing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** The capability retains the original issuer; plain path lists are never an input. */
export class SandboxMetadataLayout {
  readonly readOnlyRoots: readonly string[];
  readonly writableRoots: readonly string[];
  readonly missingRoots: readonly string[];
  readonly linkedProtectedNames: readonly string[];
  readonly #captured: Captured[] = [];
  readonly #rootIdentity: string;
  readonly #checkerMirror: boolean;
  constructor(
    readonly workspaceRoot: string,
    private readonly scope?: SandboxExecutionScope,
  ) {
    if (
      realpathSync.native(workspaceRoot) !== workspaceRoot ||
      !lstatSync(workspaceRoot).isDirectory()
    )
      throw new Error("Sandbox workspace must be an original canonical directory");
    this.#rootIdentity = inode(lstatSync(workspaceRoot));
    this.#checkerMirror = false;
    const readOnly = new Set<string>();
    const absent = new Set<string>();
    const writable = new Set([workspaceRoot]);
    const linkedNames: string[] = [];
    if (scope) {
      scope.assert();
      scope.root.assertCurrent();
      let expectedRoot = scope.root.executionRoot;
      if (scope.checker !== undefined) {
        if (!("purpose" in scope.root) || scope.root.purpose !== "check")
          throw new Error("固定checker物理根必须消费原candidate purpose");
        expectedRoot = HuntCheckExecution.workspaceRoot(scope.checker, scope.root);
        this.#checkerMirror = expectedRoot !== scope.root.executionRoot;
      }
      if (expectedRoot !== workspaceRoot) throw new Error("Sandbox Snapshot root changed");
      for (const path of this.#checkerMirror ? [] : scope.root.necessaryWriteRoots) {
        const canonical = this.#directory(path);
        if (
          canonical !== workspaceRoot &&
          (inside(canonical, workspaceRoot) || inside(canonical, scope.root.identity.semanticRoot))
        )
          throw new Error("Snapshot metadata grant would include another business root");
        writable.add(canonical);
      }
      for (const path of this.#checkerMirror ? [] : scope.root.necessaryReadRoots) {
        const canonical = this.#existing(path);
        if (!writable.has(canonical)) readOnly.add(canonical);
      }
      if (scope.checker !== undefined) {
        if (!("purpose" in scope.root) || scope.root.purpose !== "check")
          throw new Error("固定checker资源必须消费原candidate purpose根");
        for (const path of HuntCheckExecution.readRoots(scope.checker, scope.root)) {
          const canonical = this.#existing(path);
          if (this.#checkerMirror && canonical === workspaceRoot) continue;
          if (writable.has(canonical)) throw new Error("固定checker资源不能成为业务可写根");
          readOnly.add(canonical);
        }
      }
    }
    for (const name of [".git", ".codant", ".agents"]) {
      const path = join(workspaceRoot, name);
      const entry = this.#capture(path);
      if (!entry) {
        absent.add(path);
        continue;
      }
      readOnly.add(path);
      if (entry.isSymbolicLink()) linkedNames.push(path);
      if (this.#checkerMirror && !inside(workspaceRoot, realpathSync.native(path)))
        throw new Error("checker镜像保护名指向原view之外");
      const canonical = this.#existing(path);
      readOnly.add(canonical);
      if (name !== ".git") continue;
      const actual = lstatSync(canonical);
      const gitDir = actual.isDirectory()
        ? canonical
        : this.#gitPointer(canonical, dirname(path), true);
      readOnly.add(gitDir);
      const common = join(gitDir, "commondir");
      if (this.#capture(common)) readOnly.add(this.#gitPointer(common, gitDir, false));
    }
    // Only the original Snapshot can make its exact private Git directory writable.
    for (const path of writable) if (path !== workspaceRoot) readOnly.delete(path);
    this.readOnlyRoots = Object.freeze([...readOnly]);
    this.writableRoots = Object.freeze([...writable]);
    this.missingRoots = Object.freeze([...absent]);
    this.linkedProtectedNames = Object.freeze(linkedNames);
    this.assertCurrent();
  }
  #capture(path: string): Stats | undefined {
    try {
      const info = lstatSync(path);
      if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink())
        throw new Error("Unsupported sandbox metadata entry");
      this.#captured.push({ path, identity: info.isDirectory() ? inode(info) : identity(info) });
      return info;
    } catch (error) {
      if (!missing(error)) throw error;
      this.#captured.push({ path, identity: null, parent: inode(lstatSync(dirname(path))) });
      return undefined;
    }
  }
  #existing(path: string): string {
    if (!isAbsolute(path)) throw new Error("Sandbox metadata path must be absolute");
    const canonical = realpathSync.native(path);
    const info = this.#capture(canonical);
    if (!info || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)))
      throw new Error("Sandbox metadata is not a private regular entry");
    // A writable symlink ancestor can redirect a protected mount after inspection.
    for (
      let parent = dirname(path);
      inside(this.workspaceRoot, parent) && parent !== this.workspaceRoot;
      parent = dirname(parent)
    )
      if (lstatSync(parent).isSymbolicLink())
        throw new Error("Writable metadata ancestor is a symlink");
    return canonical;
  }
  #directory(path: string): string {
    const canonical = this.#existing(path);
    if (!lstatSync(canonical).isDirectory())
      throw new Error("Sandbox metadata root is not a directory");
    return canonical;
  }
  #gitPointer(path: string, base: string, gitfile: boolean): string {
    const canonical = this.#existing(path);
    const fd = openSync(
      canonical,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const original = new OriginalNativeFd(fd);
    let bytes: Buffer;
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 4096)
        throw new Error("Git metadata pointer is not a bounded regular file");
      bytes = Buffer.alloc(before.size);
      let at = 0;
      while (at < bytes.length) {
        const count = readSync(fd, bytes, at, bytes.length - at, at);
        if (!count) throw new Error("Git metadata pointer ended early");
        at += count;
      }
      if (identity(before) !== identity(fstatSync(fd)))
        throw new Error("Git metadata pointer changed");
    } finally {
      try {
        original.close();
      } catch (cause) {
        throw original.error([cause]);
      }
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const match = (
      gitfile ? /^gitdir: ([^\r\n\0]+)(?:\r?\n)?$/u : /^([^\r\n\0]+)(?:\r?\n)?$/u
    ).exec(text);
    if (!match?.[1]) throw new Error("Git metadata pointer is malformed");
    const target = resolve(base, match[1]);
    if (
      this.#checkerMirror &&
      (!inside(this.workspaceRoot, target) ||
        !inside(this.workspaceRoot, realpathSync.native(target)))
    )
      throw new Error("checker镜像Git pointer越出原view，未授外部Git读取权");
    return this.#directory(target);
  }
  assertCurrent(): void {
    this.scope?.assert();
    this.scope?.root.assertCurrent();
    if (this.scope?.checker !== undefined) {
      if (!("purpose" in this.scope.root) || this.scope.root.purpose !== "check")
        throw new Error("固定checker读取purpose已变化");
      HuntCheckExecution.readRoots(this.scope.checker, this.scope.root);
      if (
        HuntCheckExecution.workspaceRoot(this.scope.checker, this.scope.root) !== this.workspaceRoot
      )
        throw new Error("checker原物理workspace已撤销或变化");
    }
    if (
      realpathSync.native(this.workspaceRoot) !== this.workspaceRoot ||
      inode(lstatSync(this.workspaceRoot)) !== this.#rootIdentity
    )
      throw new Error("Sandbox workspace identity changed");
    for (const item of this.#captured) {
      let info: Stats | undefined;
      try {
        info = lstatSync(item.path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
      if (item.identity === null) {
        if (info || inode(lstatSync(dirname(item.path))) !== item.parent)
          throw new Error("Missing metadata path changed");
      } else if (!info || (info.isDirectory() ? inode(info) : identity(info)) !== item.identity)
        throw new Error("Sandbox metadata identity changed");
    }
  }
}
