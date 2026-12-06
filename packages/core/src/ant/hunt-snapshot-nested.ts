import { dirname, join, resolve } from "node:path";

import type { CapturedGitMetadata, GitRepositoryContext } from "./hunt-git-context.js";
import type { HuntGit } from "./hunt-git.js";
import type { GitSelectionEntry } from "./hunt-snapshot-selection.js";

export type GitNestedInput = Readonly<{
  context: GitRepositoryContext;
  entry: GitSelectionEntry;
  marker: CapturedGitMetadata;
  head: CapturedGitMetadata | null;
  common: CapturedGitMetadata;
  signatures: readonly CapturedGitMetadata[];
  privatePath: string;
  assertCurrent: () => void;
}>;

/** Nested selection preserves only original recognition facts; it never reads nested worktree payloads. */
export class HuntSnapshotNested {
  readonly #inputs = new Set<GitNestedInput>();
  readonly #captures = new Map<GitSelectionEntry, Promise<boolean>>();
  constructor(
    private readonly refs: {
      guard: () => void;
      assertSelection: (entry: GitSelectionEntry) => void;
      capture: (
        git: HuntGit,
        descriptor: CapturedGitMetadata["descriptor"],
      ) => Promise<CapturedGitMetadata>;
      assertCaptured: (captured: CapturedGitMetadata) => void;
      beginRetain: () => void;
      holdRetain: (promise: Promise<unknown>) => void;
    },
  ) {}

  assertIssued(input: GitNestedInput): void {
    this.refs.guard();
    if (!this.#inputs.has(input)) throw new Error("nested事实不是同原Snapshot issued capture");
    input.assertCurrent();
    this.refs.assertSelection(input.entry);
    this.refs.assertCaptured(input.marker);
    if (input.head !== null) this.refs.assertCaptured(input.head);
    this.refs.assertCaptured(input.common);
    for (const signature of input.signatures) this.refs.assertCaptured(signature);
  }

  capture(git: HuntGit, context: GitRepositoryContext, entry: GitSelectionEntry): Promise<boolean> {
    this.refs.guard();
    git.assertContextCurrent(context);
    this.refs.assertSelection(entry);
    if (entry.kind !== "directory" || entry.repositoryPath === "")
      throw new Error("原nested recognition缺实际子目录cap");
    const previous = this.#captures.get(entry);
    if (previous !== undefined) return previous;
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      const routes = git.describeMetadataRoutes(context);
      const marker = await this.refs.capture(
        git,
        routes.nestedMarker(context.worktree, entry.repositoryPath),
      );
      if (
        marker.proof.state === "absent" ||
        marker.proof.state === "not-directory" ||
        marker.proof.state === "oversized"
      )
        return false;
      let gitDir = marker.descriptor.sourcePath;
      if (marker.proof.state === "file") {
        const raw = marker.bytes;
        if (!raw.subarray(0, 8).equals(Buffer.from("gitdir: "))) return false;
        let end = raw.length;
        while (end > 0 && (raw[end - 1] === 10 || raw[end - 1] === 13)) end--;
        if (end < 9) return false;
        const value = raw.subarray(8, end);
        if (
          value.includes(0) ||
          value.length > 4096 ||
          !Buffer.from(value.toString("utf8")).equals(value)
        )
          throw new Error("原nested gitfile target无法无损表达为宿主授权路径");
        gitDir = resolve(dirname(marker.descriptor.sourcePath), value.toString("utf8"));
      } else if (marker.proof.state !== "directory") return false;
      const head = await this.refs.capture(git, routes.nestedHead(marker.descriptor, gitDir));
      if (head.proof.state === "absent" || head.proof.state === "not-directory") return false;
      const common = await this.refs.capture(
        git,
        routes.nestedRecognition(marker.descriptor, gitDir, "commondir"),
      );
      let commonDir = gitDir;
      if (common.proof.state === "file") {
        let end = common.bytes.length;
        while (end > 0 && (common.bytes[end - 1] === 10 || common.bytes[end - 1] === 13)) end--;
        const value = common.bytes.subarray(0, end);
        if (
          value.length === 0 ||
          value.includes(0) ||
          value.length > 4096 ||
          !Buffer.from(value.toString("utf8")).equals(value)
        )
          throw new Error("原nested commondir无法无损表达为已授权路径");
        commonDir = resolve(gitDir, value.toString("utf8"));
      } else if (common.proof.state !== "absent")
        throw new Error("原nested commondir不是可读指针或真实缺失");
      const signatures: CapturedGitMetadata[] = [];
      for (const name of ["objects", "refs"] as const)
        signatures.push(
          await this.refs.capture(
            git,
            routes.nestedRecognition(marker.descriptor, commonDir, name),
          ),
        );
      const input: GitNestedInput = Object.freeze({
        context,
        entry,
        marker,
        head,
        common,
        signatures: Object.freeze(signatures),
        privatePath: join(context.privateView.worktree, ...entry.repositoryPath.split("/"), ".git"),
        assertCurrent: () => {
          this.refs.guard();
          git.assertContextCurrent(context);
        },
      });
      this.#inputs.add(input);
      this.assertIssued(input);
      await context.privateView.mapNested(input);
      const recognized = await git.recognizeNested(input);
      this.assertIssued(input);
      return recognized;
    });
    this.#captures.set(entry, original);
    this.refs.holdRetain(original);
    return original;
  }
}
