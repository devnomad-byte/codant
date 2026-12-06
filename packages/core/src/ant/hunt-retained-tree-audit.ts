import { createHash } from "node:crypto";
import type { HuntArtifact } from "./hunt-artifact.js";
import type { HuntRetainedTree } from "./hunt-snapshot-retained.js";

export type HuntRetainedTreeAuditData =
  | {
      kind: "retained-tree-policy";
      version: 1;
      stage: "baseline";
      sourceRoot: string;
      treeSHA256: string;
      entries: number;
      exclusions: number;
    }
  | {
      kind: "retained-tree-entry";
      version: 1;
      stage: "baseline";
      ordinal: number;
      entryJSON: string;
    }
  | {
      kind: "retained-tree-exclusion";
      version: 1;
      stage: "baseline";
      ordinal: number;
      exclusionJSON: string;
    }
  | {
      kind: "retained-tree-complete";
      version: 1;
      stage: "baseline";
      treeSHA256: string;
      entries: number;
      exclusions: number;
      rawDescriptionSHA256: string;
    };
/** Retain the actual issued baseline description, including native coordinates and link comparison bytes. */
export async function retainHuntTreeAudit(
  artifact: HuntArtifact,
  tree: HuntRetainedTree,
  assertTree: (tree: HuntRetainedTree) => void,
  guard: () => void,
): Promise<void> {
  guard();
  assertTree(tree);
  await tree.check();
  guard();
  assertTree(tree);
  const hash = createHash("sha256");
  let bytes = 0;
  const append = async (data: HuntRetainedTreeAuditData): Promise<void> => {
    guard();
    assertTree(tree);
    const length = Buffer.byteLength(JSON.stringify(data)) + 1;
    bytes += length;
    if (length > 65536 || bytes > 32 * 1024 * 1024)
      throw new Error("完整retained-tree审计超过原64KiB行/32MiB描述预算");
    await artifact.append(data.kind, guard, data);
    guard();
    assertTree(tree);
  };
  await append({
    kind: "retained-tree-policy",
    version: 1,
    stage: "baseline",
    sourceRoot: tree.sourceRoot,
    treeSHA256: tree.sha256,
    entries: tree.entries.length,
    exclusions: tree.exclusions.length,
  });
  for (const [ordinal, entry] of tree.entries.entries()) {
    const entryJSON = JSON.stringify(entry);
    hash.update(entryJSON + "\n");
    await append({
      kind: "retained-tree-entry",
      version: 1,
      stage: "baseline",
      ordinal,
      entryJSON,
    });
  }
  for (const [ordinal, entry] of tree.exclusions.entries()) {
    const exclusionJSON = JSON.stringify(entry);
    hash.update(exclusionJSON + "\n");
    await append({
      kind: "retained-tree-exclusion",
      version: 1,
      stage: "baseline",
      ordinal,
      exclusionJSON,
    });
  }
  const sha256 = hash.digest("hex");
  if (sha256 !== tree.sha256) throw new Error("同issued retained-tree完整描述/hash变化");
  await tree.check();
  guard();
  assertTree(tree);
  await append({
    kind: "retained-tree-complete",
    version: 1,
    stage: "baseline",
    treeSHA256: tree.sha256,
    entries: tree.entries.length,
    exclusions: tree.exclusions.length,
    rawDescriptionSHA256: sha256,
  });
}
