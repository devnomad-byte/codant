import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { HuntRetainedTree } from "./hunt-snapshot-retained.js";
export type HuntCapturedTargetFacts = Readonly<{ tree: HuntRetainedTree; root: string }>;
/** Actual maps remain private; only same-issued captures can produce detached installation facts. */
export class HuntCapturedSourceFacts {
  readonly #issued = new WeakSet<HuntCapturedTargetFacts>();
  constructor(
    private readonly refs: {
      root: () => string | undefined;
      entries: Map<string, SnapshotEntry>;
      guard: () => void;
      assertTree: (tree: HuntRetainedTree) => void;
    },
  ) {}
  describe(tree: HuntRetainedTree): HuntCapturedTargetFacts {
    this.refs.guard();
    this.refs.assertTree(tree);
    const root = this.refs.root();
    if (root === undefined || root !== tree.sourceRoot)
      throw new Error("targetfacts缺同captured原root");
    const cap = Object.freeze({ tree, root });
    this.#issued.add(cap);
    return cap;
  }
  assert(cap: HuntCapturedTargetFacts): void {
    this.refs.guard();
    if (!this.#issued.has(cap) || cap.root !== this.refs.root())
      throw new Error("targetfacts缺同Snapshot源实体注册");
    this.refs.assertTree(cap.tree);
  }
  copy(cap: HuntCapturedTargetFacts): ReadonlyMap<string, SnapshotEntry> {
    this.assert(cap);
    return new Map(
      [...this.refs.entries].map(([path, entry]) => [
        path,
        {
          facts: Object.freeze({ ...entry.facts }),
          ...(entry.names ? { names: new Set(entry.names) } : {}),
          ...(entry.target ? { target: Buffer.from(entry.target) } : {}),
        },
      ]),
    );
  }
}
