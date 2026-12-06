import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { WorkingBaselineEntry } from "./hunt-snapshot-baseline.js";
import type { HuntTreeAnnotation, HuntRetainedTree } from "./hunt-snapshot-retained.js";

type Annotation = HuntTreeAnnotation;
type ResultRefs = {
  sourceRoot: string;
  guard: () => void;
  assertExecution: (root: HuntExecutionRoot) => void;
  annotate: (root: HuntExecutionRoot, entry: WorkingBaselineEntry) => Annotation;
  sourceAnnotation: (entry: WorkingBaselineEntry) => Annotation;
  create: (
    stage: "result" | "target",
    sourceRoot: string,
    current: () => void,
    annotate?: (entry: WorkingBaselineEntry) => Annotation,
  ) => HuntSnapshot;
  beginRetain: () => void;
  holdRetain: (promise: Promise<unknown>) => void;
};

/** Actual descendants retain their own original Snapshot IO owners inside the same parent lifecycle. */
export class HuntSnapshotResults {
  readonly #snapshots = new Set<HuntSnapshot>();
  readonly #trees = new Map<"result" | "target", Promise<HuntRetainedTree>>();
  readonly #issued = new Map<HuntRetainedTree, HuntSnapshot>();
  constructor(private readonly refs: ResultRefs) {}
  #capture(
    stage: "result" | "target",
    sourceRoot: string,
    current: () => void,
    annotate?: (entry: WorkingBaselineEntry) => Annotation,
  ): Promise<HuntRetainedTree> {
    this.refs.guard();
    current();
    const previous = this.#trees.get(stage);
    if (previous !== undefined) return previous;
    const snapshot = this.refs.create(stage, sourceRoot, current, annotate);
    this.#snapshots.add(snapshot);
    this.refs.beginRetain();
    const original = (async () => {
      await snapshot.capture();
      const tree = snapshot.describeRetainedTree();
      snapshot.assertRetainedTree(tree);
      current();
      this.#issued.set(tree, snapshot);
      return tree;
    })();
    this.#trees.set(stage, original);
    this.refs.holdRetain(original);
    return original;
  }
  captureResult(root: HuntExecutionRoot): Promise<HuntRetainedTree> {
    this.refs.assertExecution(root);
    return this.#capture(
      "result",
      root.executionRoot,
      () => this.refs.assertExecution(root),
      (entry) => this.refs.annotate(root, entry),
    );
  }
  captureTarget(): Promise<HuntRetainedTree> {
    return this.#capture(
      "target",
      this.refs.sourceRoot,
      this.refs.guard,
      this.refs.sourceAnnotation,
    );
  }
  sourceSnapshot(tree: HuntRetainedTree): HuntSnapshot {
    this.assert(tree);
    const snapshot = this.#issued.get(tree);
    if (snapshot === undefined) throw new Error("target原Snapshot缺issuer");
    return snapshot;
  }
  assert(tree: HuntRetainedTree): void {
    this.refs.guard();
    const snapshot = this.#issued.get(tree);
    if (snapshot === undefined) throw new Error("成果/当前目标树不是同原Snapshot派生issuer");
    snapshot.assertRetainedTree(tree);
  }
  async checkSource(tree: HuntRetainedTree): Promise<void> {
    this.assert(tree);
    await tree.baseline.check();
    this.assert(tree);
  }
  assertSettled(): void {
    for (const snapshot of this.#snapshots) snapshot.assertSettled();
  }
  assertPhysicalSettled(): void {
    for (const snapshot of this.#snapshots) snapshot.assertPhysicalSettled();
  }
  async finish(): Promise<void> {
    const done = await Promise.allSettled(
      [...this.#snapshots].map((snapshot) => snapshot.finish()),
    );
    const errors = done.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length !== 0) throw new AggregateError(errors, "原成果和目标Snapshot关闭未确认");
    this.assertSettled();
  }
}
