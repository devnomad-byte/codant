import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, opendir, readlink } from "node:fs/promises";
import { dirname, join, parse, relative, sep } from "node:path";
import { getSystemErrorMap } from "node:util";

import { filesystemPathKey, gitMetadataPath } from "../platform.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntSnapshotIO, Held } from "./hunt-snapshot-io.js";
import { contains } from "./read-boundary.js";
import type { WriteRoot } from "./write-domain.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "uid" | "mode" | "nlink" | "size" | "mtimeNs" | "ctimeNs">
>;
type Stamp = {
  path: string;
  facts: Facts;
  kind: "directory" | "file" | "symlink";
  target?: Buffer;
};
type NamespaceFacts = {
  execution: HuntExecutionRoot;
  version: number;
  roots: readonly string[];
  scopeRoot: WriteRoot;
  fileEntities: readonly string[];
  entries: number;
  names: number;
  metadataBytes: number;
  sha256: string;
  assertCurrent: () => void;
  assertIssuerCurrent: () => void;
};
export type HuntExecutionNamespace = Readonly<
  NamespaceFacts &
    ({ independent: true } | { independent: false; reason: string; resourcesClosed: true })
>;
class NamespaceGap extends Error {}
type NamespaceRefs = {
  runtimeGuard: () => void;
  physical: HuntSnapshotIO;
  guard: (cap: HuntExecutionRoot) => void;
  assertIssued: (cap: HuntExecutionRoot) => void;
  assertOwnedRoot: (path: string) => void;
  sourceEntities: () => ReadonlySet<string>;
  beginRetain: () => void;
  holdRetain: (original: Promise<unknown>) => void;
  resourcesConfirmed: () => boolean;
};

/** Opaque workspace commands borrow one Snapshot's physical IO and keep real current namespace evidence. */
export class HuntExecutionInventory {
  readonly #systemErrors = getSystemErrorMap();
  #version = 0;
  #latest: HuntExecutionNamespace | undefined;
  #stamps: readonly Stamp[] = [];
  #preflight: Promise<HuntExecutionNamespace> | undefined;
  constructor(private readonly refs: NamespaceRefs) {}

  #facts(value: BigIntStats): Facts {
    return Object.freeze({
      dev: value.dev,
      ino: value.ino,
      uid: value.uid,
      mode: value.mode,
      nlink: value.nlink,
      size: value.size,
      mtimeNs: value.mtimeNs,
      ctimeNs: value.ctimeNs,
    });
  }
  #same(a: Facts, b: BigIntStats): boolean {
    return (
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.uid === b.uid &&
      a.mode === b.mode &&
      a.nlink === b.nlink &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs
    );
  }
  #entity(facts: Facts): string {
    if (facts.dev < 0n || facts.ino <= 0n) throw new NamespaceGap("unknown-inode");
    return "inode:" + facts.dev + ":" + facts.ino;
  }
  #guard(cap: HuntExecutionRoot, deadline: number): void {
    this.refs.guard(cap);
    if (Date.now() >= deadline) throw new NamespaceGap("metadata-deadline");
  }
  invalidate(cap: HuntExecutionRoot): void {
    this.refs.assertIssued(cap);
    this.#version++;
    this.#latest = undefined;
  }
  assertIssuerCurrent(witness: HuntExecutionNamespace): void {
    this.refs.runtimeGuard();
    this.refs.assertIssued(witness.execution);
    if (witness !== this.#latest || witness.version !== this.#version)
      throw new Error("原namespace能力已失效");
  }
  assertCurrent(witness: HuntExecutionNamespace): void {
    this.assertIssuerCurrent(witness);
    const deadline = Date.now() + 30_000;
    for (const root of witness.roots) this.refs.assertOwnedRoot(root);
    for (const stamp of this.#stamps) {
      this.#guard(witness.execution, deadline);
      const current = lstatSync(stamp.path, { bigint: true });
      if (
        !this.#same(stamp.facts, current) ||
        (witness.independent && stamp.kind === "file" && current.nlink !== 1n) ||
        (stamp.target !== undefined &&
          !stamp.target.equals(readlinkSync(stamp.path, { encoding: "buffer" })))
      )
        throw new Error("原namespace当前实体/成员/链接版本变化，原hold保留unknown");
    }
  }

  preflight(cap: HuntExecutionRoot, reuseCurrent = false): Promise<HuntExecutionNamespace> {
    this.refs.guard(cap);
    if (this.#preflight !== undefined) return this.#preflight;
    if (reuseCurrent && this.#latest?.execution === cap && this.#latest.independent) {
      // The write scope may still own this exact proof after a sibling handoff.
      this.assertCurrent(this.#latest);
      return Promise.resolve(this.#latest);
    }
    this.invalidate(cap);
    const version = this.#version;
    this.refs.beginRetain();
    const original = this.#capture(cap, version);
    this.#preflight = original;
    this.refs.holdRetain(original);
    void original.then(
      () => {
        if (this.#preflight === original) this.#preflight = undefined;
      },
      () => {
        if (this.#preflight === original) this.#preflight = undefined;
      },
    );
    return original;
  }

  async #close(held: Held, failure: unknown): Promise<void> {
    try {
      await this.refs.physical.close(held);
    } catch (error) {
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), error],
        "当前namespace原Dir首次close未确认",
      );
    }
  }

  async #capture(cap: HuntExecutionRoot, version: number): Promise<HuntExecutionNamespace> {
    const deadline = Date.now() + 30_000,
      hash = createHash("sha256"),
      stamps: Stamp[] = [];
    const entities = new Set<string>(),
      files = new Set<string>(),
      forbidden = this.refs.sourceEntities();
    let gap: NamespaceGap | undefined;
    let names = 0,
      metadataBytes = 0;
    const consume = (bytes: number): void => {
      metadataBytes += bytes;
      if (metadataBytes > 32 * 1024 * 1024) throw new NamespaceGap("metadata-budget");
    };
    const roots = [...new Set([cap.executionRoot, ...cap.necessaryWriteRoots])].filter(
      (root, index, all) =>
        !all.some((parent, other) => other !== index && contains(parent, root, false)),
    );
    const visit = async (path: string): Promise<void> => {
      this.#guard(cap, deadline);
      if (stamps.length >= 100_000 || Buffer.byteLength(path) > 4096)
        throw new NamespaceGap("entry-path-budget");
      const before = await this.refs.physical.io(() => lstat(path, { bigint: true })),
        facts = this.#facts(before);
      const entity = this.#entity(facts);
      if (forbidden.has(entity) || entities.has(entity))
        throw new NamespaceGap("shared-source-or-duplicate-entity");
      entities.add(entity);
      const kind = before.isDirectory()
        ? "directory"
        : before.isFile()
          ? "file"
          : before.isSymbolicLink()
            ? "symlink"
            : undefined;
      if (kind === undefined || (kind !== "directory" && before.nlink !== 1n))
        throw new NamespaceGap("special-or-shared-nlink");
      const stamp: Stamp = { path, facts, kind };
      stamps.push(stamp);
      const encoded = JSON.stringify([
        path,
        kind,
        Object.values(facts).map((value) => String(value)),
      ]);
      consume(Buffer.byteLength(encoded));
      hash.update(encoded + "\n");
      if (kind === "file") files.add(entity);
      else if (kind === "symlink") {
        stamp.target = await this.refs.physical.io(() => readlink(path, { encoding: "buffer" }));
        consume(stamp.target.length);
        hash.update(stamp.target);
      } else {
        const held = await this.refs.physical.acquire(() =>
          opendir(path, {
            encoding: "buffer" as BufferEncoding,
            bufferSize: 1,
            recursive: false,
          }),
        );
        let failure: unknown;
        try {
          const seen = new Set<string>();
          for (;;) {
            this.#guard(cap, deadline);
            const item = await this.refs.physical.io(() => (held.handle as Dir).read());
            if (item === null) break;
            const raw = this.refs.physical.directoryNameBytes(item);
            if (raw === undefined) throw new NamespaceGap("unproven-directory-name");
            const name = raw.toString("utf8");
            if (
              !Buffer.from(name).equals(raw) ||
              !name ||
              name === "." ||
              name === ".." ||
              name.includes("/") ||
              name.includes(sep) ||
              name.includes("\0") ||
              seen.has(filesystemPathKey(name))
            )
              throw new NamespaceGap("ambiguous-or-unrepresentable-name");
            if (++names > 100_000) throw new NamespaceGap("name-budget");
            seen.add(filesystemPathKey(name));
            consume(raw.length);
            hash.update(raw);
            hash.update("\0");
            await visit(join(path, name));
          }
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          await this.#close(held, failure);
        }
      }
      this.#guard(cap, deadline);
      if (!this.#same(facts, await this.refs.physical.io(() => lstat(path, { bigint: true }))))
        throw new Error("当前namespace扫描期间实体/成员变化，保留global范围");
    };
    try {
      for (const root of roots) {
        this.refs.assertOwnedRoot(root);
        await visit(root);
      }
      const byPath = new Map(stamps.map((stamp) => [filesystemPathKey(stamp.path), stamp]));
      const byEntity = new Map(stamps.map((stamp) => [this.#entity(stamp.facts), stamp]));
      const split = (path: string): string[] =>
        path.split(sep === "/" ? "/" : /[\/]/u).filter(Boolean);
      const route = (
        own: string,
        target: Buffer,
      ): { root: string; base: string[]; queue: string[] } => {
        const text = target.toString("utf8");
        if (
          !Buffer.from(text).equals(target) ||
          !text ||
          target.length > 4096 ||
          target.includes(0)
        )
          throw new NamespaceGap("unrepresentable-link");
        const rootPart = parse(text).root;
        if (rootPart === "") {
          const root = roots
            .filter((value) => contains(value, own, false))
            .sort((a, b) => b.length - a.length)[0];
          if (root === undefined) throw new NamespaceGap("external-link-parent");
          return {
            root,
            base: split(relative(root, dirname(own))),
            queue: split(text),
          };
        }
        const prefix =
          sep === "/" ? rootPart : gitMetadataPath(dirname(own), rootPart, cap.executionRoot);
        const tokens = [...split(prefix), ...split(text.slice(rootPart.length))];
        const root = roots
          .slice()
          .sort((a, b) => b.length - a.length)
          .find((value) => {
            const parts = split(value);
            return (
              parts.length <= tokens.length &&
              parts.every((part, index) => {
                const token = tokens[index];
                if (token === undefined) throw new Error("原namespace根组件缺实际原token");
                return filesystemPathKey(part) === filesystemPathKey(token);
              })
            );
          });
        if (root === undefined) throw new NamespaceGap("external-link");
        return { root, base: [], queue: tokens.slice(split(root).length) };
      };
      for (const link of stamps.filter((stamp) => stamp.kind === "symlink")) {
        const originalTarget = link.target;
        if (originalTarget === undefined) throw new Error("原namespace链接缺已捕raw target");
        let state = route(link.path, originalTarget),
          hops = 0,
          bytes = 0;
        const seen = new Map<string, string[]>();
        while (state.queue.length !== 0) {
          this.#guard(cap, deadline);
          const part = state.queue.shift();
          if (part === undefined) throw new Error("原namespace队列缺实际原组件");
          if (part === ".") continue;
          if (part === "..") {
            if (state.base.length === 0) throw new NamespaceGap("link-expands-outside-root");
            state.base.pop();
            continue;
          }
          let path = join(state.root, ...state.base, part),
            next = byPath.get(filesystemPathKey(path));
          if (next === undefined) {
            const actual = await this.refs.physical.io(async () => {
              try {
                return await lstat(path, { bigint: true });
              } catch (error) {
                if (
                  error instanceof Error &&
                  "errno" in error &&
                  typeof error.errno === "number" &&
                  Number.isInteger(error.errno) &&
                  error.errno < 0 &&
                  "code" in error &&
                  "syscall" in error &&
                  error.syscall === "lstat" &&
                  "path" in error &&
                  error.path === path &&
                  this.#systemErrors.get(error.errno)?.[0] === error.code &&
                  (error.code === "ENOENT" || error.code === "ENOTDIR")
                )
                  return undefined;
                throw error;
              }
            });
            if (actual === undefined) break;
            next = byEntity.get(this.#entity(actual));
            if (next === undefined || !this.#same(next.facts, actual))
              throw new NamespaceGap("unproven-current-link-alias");
            path = next.path;
          }
          if (next.kind === "symlink") {
            const prior = seen.get(next.path);
            if (
              prior !== undefined &&
              state.queue.length >= prior.length &&
              prior.every(
                (token, index) => token === state.queue[state.queue.length - prior.length + index],
              )
            )
              break;
            bytes +=
              next.path.length +
              state.queue.reduce((sum, token) => sum + Buffer.byteLength(token), 0);
            if (++hops > 100_000 || bytes > 32 * 1024 * 1024)
              throw new NamespaceGap("link-closure-budget");
            seen.set(next.path, [...state.queue]);
            const originalTarget = next.target;
            if (originalTarget === undefined) throw new Error("原namespace链接缺已捕raw target");
            const target = route(next.path, originalTarget);
            state = { ...target, queue: [...target.queue, ...state.queue] };
          } else {
            state.base = split(relative(state.root, path));
            if (next.kind !== "directory" && state.queue.length !== 0) break;
          }
        }
      }
    } catch (error) {
      if (!(error instanceof NamespaceGap)) throw error;
      gap = error;
    }
    for (const stamp of stamps) {
      this.refs.guard(cap);
      if (Date.now() >= deadline) {
        gap ??= new NamespaceGap("phase-deadline");
        break;
      }
      if (
        !this.#same(
          stamp.facts,
          await this.refs.physical.io(() => lstat(stamp.path, { bigint: true })),
        ) ||
        (stamp.target !== undefined &&
          !stamp.target.equals(
            await this.refs.physical.io(() => readlink(stamp.path, { encoding: "buffer" })),
          ))
      )
        throw new Error("当前namespace收尾实体/成员/链接版本变化");
    }
    if (version !== this.#version || !this.refs.resourcesConfirmed())
      throw new Error("当前namespace失效或原物理关闭未确认");
    this.refs.assertOwnedRoot(cap.executionRoot);
    const rootFacts = await this.refs.physical.io(() => lstat(cap.executionRoot, { bigint: true }));
    if (!rootFacts.isDirectory() || rootFacts.isSymbolicLink())
      throw new Error("当前namespace缺同原真实executionRoot");
    const scopeRoot: WriteRoot = Object.freeze({
      path: cap.executionRoot,
      physical: cap.executionRoot,
      key: filesystemPathKey(cap.executionRoot),
      entity: this.#entity(rootFacts),
    });
    this.refs.guard(cap);
    if (Date.now() >= deadline) gap ??= new NamespaceGap("phase-deadline");
    if (version !== this.#version || !this.refs.resourcesConfirmed())
      throw new Error("当前namespace结束时失效或原物理关闭未确认");
    const witness: HuntExecutionNamespace = Object.freeze({
      execution: cap,
      version,
      roots: Object.freeze(roots),
      scopeRoot,
      fileEntities: Object.freeze([...files]),
      entries: stamps.length,
      names,
      metadataBytes,
      sha256: hash.digest("hex"),
      ...(gap === undefined
        ? { independent: true as const }
        : {
            independent: false as const,
            reason: gap.message,
            resourcesClosed: true as const,
          }),
      assertCurrent: () => this.assertCurrent(witness),
      assertIssuerCurrent: () => this.assertIssuerCurrent(witness),
    });
    this.#stamps = Object.freeze(stamps);
    this.#latest = witness;
    this.assertIssuerCurrent(witness);
    return witness;
  }
}
