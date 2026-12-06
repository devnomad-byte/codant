import { createHash } from "node:crypto";
import { lstat, opendir, readlink } from "node:fs/promises";
import type { BigIntStats, Dir } from "node:fs";
import { join } from "node:path";
import { sameFileMetadata } from "./file-version.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { HuntMergeNode } from "./hunt-filesystem-three-way.js";
type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
type NodeFacts = { facts: Facts; names?: ReadonlySet<string>; link?: Buffer };
/** One same-owner registry binds every complete materialized entity and exact immediate name set. */
export class HuntCandidateVerification {
  readonly #facts = new Map<string, NodeFacts>();
  #root: string | undefined;
  #digest: string | undefined;
  constructor(
    private readonly refs: {
      physical: HuntSnapshotIO;
      completeModes?: boolean;
      guard: () => void;
      facts: (facts: BigIntStats) => Facts;
    },
  ) {}
  #same(before: Facts, after: Facts): boolean {
    return (
      sameFileMetadata(before, after) &&
      before.mode === after.mode &&
      before.uid === after.uid &&
      before.nlink === after.nlink
    );
  }
  async #names(path: string): Promise<Set<string>> {
    this.refs.guard();
    const held = await this.refs.physical.acquire(() =>
      opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1, recursive: false }),
    );
    const names = new Set<string>();
    let failure: unknown;
    try {
      for (;;) {
        this.refs.guard();
        const item = await this.refs.physical.io(() => (held.handle as Dir).read());
        if (item === null) break;
        const raw = this.refs.physical.directoryNameBytes(item);
        if (raw === undefined || !Buffer.from(raw.toString("utf8")).equals(raw))
          throw new Error("候选目录名字缺完整UTF8原字节");
        const name = raw.toString("utf8");
        if (names.has(name)) throw new Error("候选目录名字重复");
        names.add(name);
        if (names.size > 100_000) throw new Error("候选名字预算超过10万");
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "候选name和首次close未确认",
        );
      }
    }
    return names;
  }
  async seal(
    root: string,
    nodes: readonly HuntMergeNode[],
    links: ReadonlyMap<string, Buffer>,
  ): Promise<string> {
    this.refs.guard();
    if (this.#root !== undefined) throw new Error("完整候选facts不得换issuer或重新封口");
    const expected = new Map<string, Set<string>>();
    for (const node of nodes) if (node.type === "directory") expected.set(node.path, new Set());
    for (const node of nodes) {
      if (node.path === ".") continue;
      const parts = node.path.split("/"),
        name = parts.pop();
      const parent = parts.join("/") || ".";
      if (name === undefined || !expected.has(parent)) throw new Error("完整候选缺真实父目录");
      expected.get(parent)?.add(name);
    }
    const hash = createHash("sha256");
    for (const node of nodes) {
      this.refs.guard();
      const path = node.path === "." ? root : join(root, ...node.path.split("/"));
      const stat = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        node.type === "file"
          ? !stat.isFile()
          : node.type === "directory"
            ? !stat.isDirectory() || stat.isSymbolicLink()
            : !stat.isSymbolicLink()
      )
        throw new Error("候选物化真实type与完整plan不一致");
      if (this.refs.completeModes === true && stat.mode !== BigInt(node.mode))
        throw new Error("seed filesystem mode cannot be represented by actual materialized entity");
      const fact: NodeFacts = { facts: this.refs.facts(stat) };
      if (node.type === "directory") {
        const names = await this.#names(path),
          declared = expected.get(node.path);
        if (
          declared === undefined ||
          names.size !== declared.size ||
          [...names].some((name) => !declared.has(name))
        )
          throw new Error("完整候选名字图不闭合");
        fact.names = names;
      } else if (node.type === "symlink") {
        const text = await this.refs.physical.io(() => readlink(path, { encoding: "buffer" })),
          declared = links.get(node.path);
        if (declared === undefined || !text.equals(declared))
          throw new Error("候选完整link文本未确认");
        fact.link = Buffer.from(text);
      }
      if (!this.#same(fact.facts, await this.refs.physical.io(() => lstat(path, { bigint: true }))))
        throw new Error("候选封口期间原版本变化");
      this.#facts.set(path, fact);
      hash.update(
        JSON.stringify({
          path: node.path,
          type: node.type,
          mode: node.mode,
          bytes: node.bytes,
          sha256: node.sha256,
          link: fact.link?.toString("base64") ?? null,
          names: fact.names ? [...fact.names].sort() : null,
          version: Object.fromEntries(
            Object.entries(fact.facts).map(([key, value]) => [key, String(value)]),
          ),
        }) + "\n",
      );
    }
    this.#root = root;
    return (this.#digest = hash.digest("hex"));
  }
  async readLink(root: string, digest: string, path: string): Promise<Buffer> {
    this.refs.guard();
    if (root !== this.#root || digest !== this.#digest)
      throw new Error("候选linkread缺同sealedissuer");
    const absolute = join(root, ...path.split("/")),
      original = this.#facts.get(absolute);
    if (original?.link === undefined) throw new Error("候选linkread缺同实际link登记");
    const before = await this.refs.physical.io(() => lstat(absolute, { bigint: true }));
    if (!before.isSymbolicLink() || !this.#same(original.facts, before))
      throw new Error("候选link命名原8facts变化");
    const bytes = await this.refs.physical.io(() => readlink(absolute, { encoding: "buffer" }));
    if (
      !bytes.equals(original.link) ||
      !this.#same(
        original.facts,
        await this.refs.physical.io(() => lstat(absolute, { bigint: true })),
      )
    )
      throw new Error("候选link原文本/read版本变化");
    return Buffer.from(bytes);
  }
  rootFacts(root: string, digest: string): Facts {
    this.refs.guard();
    if (root !== this.#root || digest !== this.#digest)
      throw new Error("check root缺同sealedissuer");
    const facts = this.#facts.get(root)?.facts;
    if (facts === undefined) throw new Error("完整候选缺原root8facts");
    return facts;
  }
  async check(root: string, digest: string): Promise<void> {
    this.refs.guard();
    if (root !== this.#root || digest !== this.#digest)
      throw new Error("候选终核缺同实际sealed事实");
    for (const [path, original] of this.#facts) {
      this.refs.guard();
      if (
        !this.#same(
          original.facts,
          await this.refs.physical.io(() => lstat(path, { bigint: true })),
        )
      )
        throw new Error("完整候选实体/原版本已变，checks失效");
      if (original.names) {
        const names = await this.#names(path);
        if (
          names.size !== original.names.size ||
          [...names].some((name) => !original.names?.has(name))
        )
          throw new Error("候选完整name集合已变，checks失效");
      }
      if (
        original.link &&
        !original.link.equals(
          await this.refs.physical.io(() => readlink(path, { encoding: "buffer" })),
        )
      )
        throw new Error("候选原link文本已变，checks失效");
      if (
        !this.#same(
          original.facts,
          await this.refs.physical.io(() => lstat(path, { bigint: true })),
        )
      )
        throw new Error("候选终核期间原版本变化");
    }
  }
}
