import type { HuntColdTree, HuntColdTreeEntry } from "./hunt-cold-types.js";
import type { HuntRetainedTree, HuntTreeEntry } from "./hunt-snapshot-retained.js";

/** Content contracts only: each consumer still validates its actual live or cold issuer. */
export type HuntMergeInputTree = HuntRetainedTree | HuntColdTree;
export type HuntMergeInputEntry = HuntTreeEntry | HuntColdTreeEntry;
export function pumpHuntMergeInput(
  tree: HuntMergeInputTree,
  entry: HuntMergeInputEntry,
  accept: (raw: Buffer) => Promise<void>,
): Promise<void> {
  if ("baseline" in tree) {
    if (!("original" in entry)) throw new Error("live merge input lacks original Snapshot entry");
    return tree.pump(entry, accept);
  }
  if ("original" in entry) throw new Error("cold merge input cannot adopt a live baseline entry");
  return tree.pump(entry, accept);
}
