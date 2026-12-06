import { nativeExecutableBits, nativePublicationMode } from "../platform.js";
import type {
  HuntMergeInputTree as HuntRetainedTree,
  HuntMergeInputEntry as HuntTreeEntry,
} from "./hunt-merge-input.js";
import type { MaterializedFile } from "./hunt-execution-filesystem.js";

export type HuntMergeConflict = Readonly<{
  path: string;
  kind: "binary" | "content" | "mode" | "type-or-missing" | "parent-type" | "git-stage";
  base: HuntTreeEntry | null;
  ours: HuntTreeEntry | null;
  theirs: HuntTreeEntry | null;
}>;
export type HuntMergeNode = Readonly<{
  path: string;
  type: HuntTreeEntry["type"];
  mode: string;
  source: Readonly<{ tree: HuntRetainedTree; entry: HuntTreeEntry }> | null;
  bytes: number;
  sha256: string | null;
  comparisonSHA256: string | null;
  targetBytes: string | null;
  materializedTargetBytes?: string;
  materializedLinkType?: "dir" | "file";
  output?: MaterializedFile;
}>;
export type HuntFilesystemMerge = Readonly<{
  nodes: readonly HuntMergeNode[];
  conflicts: readonly HuntMergeConflict[];
  changedPaths: readonly string[];
}>;
type MergeRefs = {
  guard: () => void;
  assertTree: (tree: HuntRetainedTree) => void;
  readFile: (tree: HuntRetainedTree, entry: HuntTreeEntry) => Promise<Buffer>;
};

/** Three complete trees determine content, full native modes, links, absence and directory ancestry. */
export class HuntFilesystemThreeWay {
  #work = 0;
  constructor(private readonly refs: MergeRefs) {}
  #guard(): void {
    this.refs.guard();
    if (++this.#work > 4_000_000) throw new Error("FS三方有界比较预算耗尽；原输入保留，未猜合并");
  }
  #mode(entry: HuntTreeEntry | undefined): string | undefined {
    return entry === undefined
      ? undefined
      : entry.type === "symlink" && !nativeExecutableBits()
        ? entry.type
        : String(nativePublicationMode(BigInt(entry.mode)));
  }
  #content(a: HuntTreeEntry | undefined, b: HuntTreeEntry | undefined): boolean {
    return a?.type === b?.type && a?.comparisonSHA256 === b?.comparisonSHA256;
  }
  #same(a: HuntTreeEntry | undefined, b: HuntTreeEntry | undefined): boolean {
    return this.#content(a, b) && this.#mode(a) === this.#mode(b);
  }
  #binary(raw: Buffer): boolean {
    return raw.includes(0) || !Buffer.from(raw.toString("utf8")).equals(raw);
  }
  async merge(
    base: HuntRetainedTree,
    ours: HuntRetainedTree,
    theirs: HuntRetainedTree,
    resolveFile?: (path: string) => Promise<MaterializedFile | undefined>,
  ): Promise<HuntFilesystemMerge> {
    for (const tree of [base, ours, theirs]) this.refs.assertTree(tree);
    const maps = [base, ours, theirs].map(
      (tree) => new Map(tree.entries.map((entry) => [entry.path, entry])),
    );
    const nodes: HuntMergeNode[] = [],
      conflicts: HuntMergeConflict[] = [];
    const paths = [
      ...new Set([base, ours, theirs].flatMap((tree) => tree.entries.map((entry) => entry.path))),
    ].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const bmap = maps[0],
      omap = maps[1],
      tmap = maps[2];
    if (bmap === undefined || omap === undefined || tmap === undefined)
      throw new Error("原完整三方树缺实际map");
    for (const path of paths) {
      this.#guard();
      const b = bmap.get(path),
        o = omap.get(path),
        t = tmap.get(path);
      const conflict = (kind: HuntMergeConflict["kind"]): void => {
        conflicts.push(
          Object.freeze({ path, kind, base: b ?? null, ours: o ?? null, theirs: t ?? null }),
        );
      };
      let chosen: HuntTreeEntry | undefined,
        tree: HuntRetainedTree = ours,
        output: MaterializedFile | undefined;
      if (this.#same(o, t)) chosen = o;
      else if (this.#same(o, b)) {
        chosen = t;
        tree = theirs;
      } else if (this.#same(t, b)) chosen = o;
      else if (
        b === undefined ||
        o === undefined ||
        t === undefined ||
        b.type !== o.type ||
        b.type !== t.type
      ) {
        conflict("type-or-missing");
        continue;
      } else {
        const mode =
          this.#mode(o) === this.#mode(t)
            ? o.mode
            : this.#mode(o) === this.#mode(b)
              ? t.mode
              : this.#mode(t) === this.#mode(b)
                ? o.mode
                : undefined;
        if (mode === undefined) {
          conflict("mode");
          continue;
        }
        if (this.#content(o, t) || this.#content(t, b)) chosen = o;
        else if (this.#content(o, b)) {
          chosen = t;
          tree = theirs;
        } else if (o.type === "file") {
          output = await resolveFile?.(path);
          if (output === undefined) {
            const bytes = await Promise.all([
              this.refs.readFile(base, b),
              this.refs.readFile(ours, o),
              this.refs.readFile(theirs, t),
            ]);
            const first = bytes[0],
              second = bytes[1],
              third = bytes[2];
            if (first === undefined || second === undefined || third === undefined)
              throw new Error("原文本三方缺实际完整输入");
            conflict(
              this.#binary(first) || this.#binary(second) || this.#binary(third)
                ? "binary"
                : "content",
            );
            continue;
          }
          chosen = Object.freeze({ ...o, mode });
        } else {
          conflict("content");
          continue;
        }
        if (chosen === undefined) throw new Error("三方同类型选择缺实际项");
        chosen = Object.freeze({ ...chosen, mode });
      }
      if (chosen === undefined) continue;
      const sourceEntry = (tree === base ? bmap : tree === ours ? omap : tmap).get(path);
      if (sourceEntry === undefined) throw new Error("选中三方项缺原tree实际entry");
      const hash = output?.sha256 ?? chosen.sha256;
      nodes.push(
        Object.freeze({
          path,
          type: chosen.type,
          mode: chosen.mode,
          source: Object.freeze({ tree, entry: sourceEntry }),
          bytes: output?.bytes ?? chosen.bytes,
          sha256: hash,
          comparisonSHA256: output !== undefined ? hash : chosen.comparisonSHA256,
          targetBytes: chosen.targetBytes,
          ...(output === undefined ? {} : { output }),
        }),
      );
    }
    const byPath = new Map(nodes.map((node) => [node.path, node]));
    for (const node of nodes)
      if (node.path !== ".") {
        const parts = node.path.split("/");
        parts.pop();
        const parent = parts.join("/") || ".";
        if (byPath.get(parent)?.type !== "directory")
          conflicts.push(
            Object.freeze({
              path: node.path,
              kind: "parent-type",
              base: bmap.get(node.path) ?? null,
              ours: omap.get(node.path) ?? null,
              theirs: tmap.get(node.path) ?? null,
            }),
          );
      }
    const changedPaths = paths.filter((path) => {
      const node = byPath.get(path),
        original = omap.get(path);
      return (
        node?.type !== original?.type ||
        node?.comparisonSHA256 !== original?.comparisonSHA256 ||
        (node === undefined
          ? undefined
          : node.type === "symlink" && !nativeExecutableBits()
            ? node.type
            : String(nativePublicationMode(BigInt(node.mode)))) !== this.#mode(original)
      );
    });
    return Object.freeze({
      nodes: Object.freeze(nodes),
      conflicts: Object.freeze(conflicts),
      changedPaths: Object.freeze(changedPaths),
    });
  }
}
