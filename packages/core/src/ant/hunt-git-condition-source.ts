import { dirname, isAbsolute, sep } from "node:path";

import { matchGitConditionBytes } from "./hunt-git-conditions.js";
import type { GitConditionWork } from "./hunt-git-conditions.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import type { CapturedGitConfig, GitConfigRow, GitConfigSource } from "./hunt-git-inputs.js";

export type GitConditionDecision = Readonly<{
  kind: "gitdir" | "onbranch" | "hasconfig" | "unknown";
  matched: boolean;
}>;

/** Raw predicates are derived only from registered native rows and the completed original context. */
export class HuntGitConditionSource {
  readonly #patterns = new Map<GitConfigRow, Promise<{ bytes: Buffer; prefix: number }>>();
  constructor(
    private readonly refs: {
      row: (source: GitConfigSource, parent: CapturedGitConfig, index: number) => GitConfigRow;
      assertContext: (context: GitRepositoryContext) => void;
      guard: () => void;
      expand: (raw: Buffer) => Promise<Buffer | null>;
      realHome: (context: GitRepositoryContext) => Promise<string | undefined>;
    },
  ) {}

  #starts(bytes: Buffer, prefix: string): boolean {
    return bytes.subarray(0, prefix.length).equals(Buffer.from(prefix));
  }
  #slash(byte: number | undefined): boolean {
    return byte === 47 || (sep !== "/" && byte === 92);
  }

  #prepare(
    row: GitConfigRow,
    parent: CapturedGitConfig,
    context: GitRepositoryContext,
    original: Buffer,
  ): Promise<{ bytes: Buffer; prefix: number }> {
    const cached = this.#patterns.get(row);
    if (cached !== undefined) return cached;
    const accepted = Promise.resolve().then(async () => {
      let pattern: Buffer = Buffer.from(original),
        prefix = 0;
      if (this.#starts(pattern, "~/") || pattern.equals(Buffer.from("~"))) {
        const home = await this.refs.realHome(context);
        if (home !== undefined)
          pattern = Buffer.concat([Buffer.from(home.split(sep).join("/")), pattern.subarray(1)]);
      } else if (pattern[0] === 126 || this.#starts(pattern, "%(prefix)/")) {
        const expanded = await this.refs.expand(pattern);
        if (expanded !== null) pattern = expanded;
      }
      this.refs.guard();
      if (pattern[0] === 46 && this.#slash(pattern[1])) {
        const origin = Buffer.from(dirname(parent.proof.origin).split(sep).join("/"));
        pattern = Buffer.concat([origin, pattern.subarray(1)]);
        prefix = origin.length + 1;
      } else {
        // Host absolute-path classification touches only a lossless path prefix; opaque suffix stays byte exact.
        const projection = pattern.toString("latin1");
        if (!isAbsolute(projection)) pattern = Buffer.concat([Buffer.from("**/"), pattern]);
      }
      if (this.#slash(pattern[pattern.length - 1]))
        pattern = Buffer.concat([pattern, Buffer.from("**")]);
      if (pattern.length > 32 * 1024 * 1024) throw new Error("原gitdir条件pattern超过32MiB");
      this.refs.guard();
      return { bytes: pattern, prefix };
    });
    this.#patterns.set(row, accepted);
    return accepted;
  }

  resolve(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    index: number,
    context: GitRepositoryContext,
    phase: "lookahead" | "effective",
    remoteURLs: readonly Buffer[],
    work: GitConditionWork,
  ): Promise<GitConditionDecision> {
    this.refs.guard();
    this.refs.assertContext(context);
    const row = this.refs.row(source, parent, index),
      key = row.rawKey;
    if (!this.#starts(key, "includeif.") || !key.subarray(-5).equals(Buffer.from(".path")))
      throw new Error("原条件缺同native真实includeIf声明");
    const condition = key.subarray(10, -5);
    return Promise.resolve().then(async () => {
      const matches = (
        pattern: Buffer,
        candidate: Buffer,
        caseFold = false,
        literalPrefix = 0,
      ): boolean =>
        matchGitConditionBytes(
          pattern,
          candidate,
          { pathname: true, caseFold, literalPrefix },
          work,
        );
      let decision: GitConditionDecision = { kind: "unknown", matched: false };
      if (this.#starts(condition, "gitdir:") || this.#starts(condition, "gitdir/i:")) {
        const insensitive = this.#starts(condition, "gitdir/i:");
        const pattern = await this.#prepare(
          row,
          parent,
          context,
          condition.subarray(insensitive ? 9 : 7),
        );
        decision = {
          kind: "gitdir",
          matched:
            matches(
              pattern.bytes,
              Buffer.from(context.layout.gitDir.split(sep).join("/")),
              insensitive,
              pattern.prefix,
            ) ||
            matches(
              pattern.bytes,
              Buffer.from(context.layout.gitDirAbsolute.split(sep).join("/")),
              insensitive,
              pattern.prefix,
            ),
        };
      } else if (this.#starts(condition, "onbranch:")) {
        let pattern = condition.subarray(9);
        if (this.#slash(pattern[pattern.length - 1]))
          pattern = Buffer.concat([pattern, Buffer.from("**")]);
        decision = {
          kind: "onbranch",
          matched: context.branch !== null && matches(pattern, Buffer.from(context.branch)),
        };
      } else if (this.#starts(condition, "hasconfig:remote.*.url:")) {
        const pattern = condition.subarray(Buffer.byteLength("hasconfig:remote.*.url:"));
        decision = {
          kind: "hasconfig",
          matched:
            phase === "lookahead" ||
            remoteURLs.some((url) => {
              this.refs.guard();
              return matches(pattern, url);
            }),
        };
      }
      this.refs.guard();
      this.refs.assertContext(context);
      return Object.freeze(decision);
    });
  }

  finish(): Promise<void> {
    return Promise.allSettled(this.#patterns.values()).then(() => {});
  }
}
