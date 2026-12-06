import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import { dataRoot } from "../platform.js";
import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import { gitMetadataReadDenied } from "../sandbox/git-metadata-policy.js";
import type { GitConfigRow } from "./hunt-git-inputs.js";
import type { GitReadFiles } from "./git-read-files.js";
import { HuntGit } from "./hunt-git.js";
import { HuntGitConfig } from "./hunt-git-config.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import { HuntSnapshot } from "./hunt-snapshot.js";
import { GitReadNoRepository } from "./git-read-error.js";
import { contains } from "./read-boundary.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import type { HuntGitReadExecution } from "./hunt-git-process.js";

/** Ordinary reads use the existing captured configuration graph without preparing the object store. */
export class GitReadSource {
  readonly #snapshot: HuntSnapshot;
  readonly #git: HuntGit;
  readonly #stop = new AbortController();
  readonly #records = createHash("sha256");
  #recordBytes = 0;
  #context: GitRepositoryContext | undefined;
  #closed = false;
  #prepared = false;
  #close: Promise<void> | undefined;
  constructor(
    private readonly deps: {
      cwd: string;
      files: GitReadFiles;
      directory: string;
      dataDirectory?: string | undefined;
      signal: AbortSignal;
      guard: () => void;
      budget: WorkspaceDiffGitBudget;
      gitMetadataPolicy?: GitMetadataPolicy | undefined;
      readExecution?: HuntGitReadExecution | undefined;
    },
  ) {
    const excluded = dataRoot(deps.dataDirectory);
    if (contains(excluded, resolve(deps.cwd), true))
      throw new Error("宿主数据目录不能成为Git工作区来源");
    const signal = AbortSignal.any([deps.signal, this.#stop.signal]);
    const guard = (): void => {
      deps.guard();
      deps.budget.assertCurrent();
    };
    this.#snapshot = new HuntSnapshot({
      sourceRoot: deps.cwd,
      signal,
      assertCurrent: guard,
      progress: () => {},
      sourceCapture: {
        kind: "git-read",
        directory: deps.directory,
        excludedPath: (path) =>
          contains(excluded, resolve(path), true) ? "original-host-data" : undefined,
        consumeBytes: (bytes) => deps.files.reserve(bytes),
        append: async (data, verify) => {
          verify();
          const bytes = Buffer.from(JSON.stringify(data));
          if (this.#recordBytes + bytes.length > 4 * 1024 * 1024)
            throw new Error("Git临时来源证明超过4MiB");
          this.#recordBytes += bytes.length;
          this.#records.update(bytes);
          verify();
        },
      },
    });
    this.#git = new HuntGit({
      sourceRoot: deps.cwd,
      managedRoot: deps.directory,
      signal,
      assertCurrent: guard,
      progress: () => {},
      workspaceDiffBudget: deps.budget,
      gitMetadataPolicy: deps.gitMetadataPolicy,
      completeConfigRows: true,
      readExecution: deps.readExecution,
    });
  }
  async prepare(): Promise<
    Readonly<{
      context: GitRepositoryContext;
      rows: HuntGitConfig["rows"];
      excludes: Buffer | undefined;
      exclude: Buffer | undefined;
      paths: ReadonlyMap<GitConfigRow, string>;
    }>
  > {
    const source = await this.#git.probe(this.#snapshot);
    if (!("repository" in source) && source.reason === "non-git")
      throw new GitReadNoRepository("普通Git缺已确认的原仓库布局", { cause: source });
    if (!("repository" in source))
      throw new Error("普通Git缺已确认的原仓库布局", { cause: source });
    const context = await this.#git.describeContext();
    this.#context = context;
    if (context.worktree.root === null) throw new Error("普通Git来源无工作树");
    const parser = await this.#snapshot.prepareConfigParser();
    const common = await this.#snapshot.captureGitConfig(this.#git, context.layout);
    const roots = await this.#git.prepareConfigRoots(context.layout, common, parser);
    const graph = new HuntGitConfig({
      git: this.#git,
      snapshot: this.#snapshot,
      source: context.layout,
      parser,
      roots,
      guard: this.deps.guard,
    });
    await graph.capture(context);
    const paths = new Map<GitConfigRow, string>(),
      files = new Map<string, string>();
    for (const row of graph.rows) {
      if (row.key !== "diff.orderfile" && row.key !== "blame.ignorerevsfile") continue;
      const parent = await graph.capturedOrigin(row.origin);
      const path = await this.#git.resolveConfigExcludes(
        context.layout,
        parent,
        row.row,
        parser,
        row.key,
      );
      if (path === null) continue;
      if (
        ![context.worktree.root, context.layout.gitDir, context.layout.commonDir].some((root) =>
          contains(root, path, false),
        ) &&
        !this.deps.gitMetadataPolicy?.allows(path)
      )
        throw gitMetadataReadDenied(path, "include");
      if (contains(dataRoot(this.deps.dataDirectory), path, true))
        throw new Error("Git配置输入进入宿主数据目录");
      let output = files.get(path);
      if (output === undefined) {
        const bytes = await this.deps.files.capture(path);
        if (bytes === undefined) throw new Error("Git配置文件输入缺失");
        const relative = "common/codant-config-inputs/" + String(files.size);
        await this.deps.files.write(relative, bytes);
        output = join(this.deps.directory, relative);
        files.set(path, output);
      }
      paths.set(row, output);
    }
    const ignores = await this.#git.prepareIgnoreRoots(context, graph, parser);
    const read = async (descriptor: typeof ignores.global): Promise<Buffer | undefined> => {
      if (descriptor === null) return undefined;
      const captured = await this.#snapshot.captureGitMetadata(this.#git, descriptor);
      if (captured.proof.state === "absent" || captured.proof.state === "not-directory")
        return undefined;
      if (captured.proof.state !== "file") throw new Error("Git ignore来源不是可确认普通文件");
      return Buffer.from(captured.bytes);
    };
    const excludes = await read(ignores.global),
      exclude = await read(ignores.exclude);
    await this.check();
    this.#prepared = true;
    return Object.freeze({ context, rows: graph.rows, excludes, exclude, paths });
  }
  async check(): Promise<void> {
    this.deps.guard();
    if (this.#context === undefined || this.#closed) throw new Error("Git配置来源尚未准备或已封口");
    // The parser view is consumed only during preparation; business reads use their own common.
    if (!this.#prepared) this.#git.assertContext(this.#context);
    else this.#context.layout.assert();
    await this.#snapshot.verifyGitConfigs(this.#git, this.#context.layout);
    await this.#snapshot.verifyGitMetadata();
    if (!this.#prepared) await this.#context.privateView.check();
    this.#snapshot.assertPhysicalSettled();
    this.#git.assertSettled();
  }
  close(): Promise<void> {
    this.#closed = true;
    this.#stop.abort(new Error("普通Git来源结束"));
    return (this.#close ??= this.#closeOriginal());
  }
  async #closeOriginal(): Promise<void> {
    const result = await Promise.allSettled([this.#git.finish(), this.#snapshot.finish()]);
    const errors = result.flatMap((item) =>
      item.status === "rejected" ? [item.reason as unknown] : [],
    );
    if (errors.length !== 0) throw new AggregateError(errors, "Git来源原进程或首次FD关闭仍未确认");
    this.#snapshot.assertPhysicalSettled();
    this.#git.assertSettled();
    await this.deps.files.adopt(this.#snapshot.gitReadOwnedPaths());
  }
}
