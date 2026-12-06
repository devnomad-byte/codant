import type { HuntArtifactData } from "./hunt-artifact.js";

export type WorkingBaselineEntry = Readonly<Extract<HuntArtifactData, { kind: "snapshot-entry" }>>;

/** Issued only by the original Snapshot after all actual WIP reads and final version checks. */
export type GitWorkingBaseline = Readonly<{
  sourceRoot: string;
  payloadRoot: string;
  entries: readonly WorkingBaselineEntry[];
  sha256: string;
  baselineComplete: true;
  assertCurrent: () => void;
  assert: () => void;
  check: () => Promise<void>;
}>;

import { createHash } from "node:crypto";

/** The one issuer borrows original Snapshot completed state, entries and retained terminal checks. */
export class HuntSnapshotBaseline {
  #workingBaseline: GitWorkingBaseline | undefined;
  constructor(
    private readonly refs: {
      guard: () => void;
      complete: () => boolean;
      entries: WorkingBaselineEntry[];
      payloadRoot: () => string;
      finalCheck: () => Promise<void>;
      beginRetain: () => void;
      holdRetain: (promise: Promise<unknown>) => void;
    },
  ) {}
  describe(): GitWorkingBaseline {
    if (this.#workingBaseline === undefined) throw new Error("原完整working baseline尚未完成");
    this.assert(this.#workingBaseline);
    return this.#workingBaseline;
  }

  assert(cap: GitWorkingBaseline): void {
    this.refs.guard();
    if (!this.refs.complete() || cap !== this.#workingBaseline || cap.entries !== this.refs.entries)
      throw new Error("working baseline不是同Snapshot已完成的真实payload能力");
    const hash = createHash("sha256");
    for (const entry of this.refs.entries) {
      this.refs.guard();
      hash.update(JSON.stringify(entry) + "\n");
    }
    if (hash.digest("hex") !== cap.sha256) throw new Error("原working baseline实体描述发生变化");
  }

  issue(root: string): void {
    Object.freeze(this.refs.entries);
    const workingHash = createHash("sha256");
    for (const entry of this.refs.entries) workingHash.update(JSON.stringify(entry) + "\n");
    const cap: GitWorkingBaseline = Object.freeze({
      sourceRoot: root,
      payloadRoot: this.refs.payloadRoot(),
      entries: this.refs.entries,
      sha256: workingHash.digest("hex"),
      baselineComplete: true,
      assertCurrent: () => {
        this.refs.guard();
        if (cap !== this.#workingBaseline) throw new Error("原working baseline已失效");
      },
      assert: () => this.assert(cap),
      check: () => {
        this.assert(cap);
        this.refs.beginRetain();
        const original = this.refs.finalCheck().then(() => this.assert(cap));
        this.refs.holdRetain(original);
        return original;
      },
    });
    this.#workingBaseline = cap;
    this.assert(cap);
  }
}
