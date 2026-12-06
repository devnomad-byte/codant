import { basename, join } from "node:path";

import type { GitReadFiles } from "./git-read-files.js";
import type { GitRepositoryContext, GitRefRoot } from "./hunt-git-context.js";
import { parseCapturedGitIndex } from "./hunt-git-index.js";

/** Only metadata used by ordinary reads is copied; object data remains the separately stated boundary. */
export class GitReadMetadata {
  readonly #captured = new Map<string, Buffer | undefined>();
  #entries = 0;
  constructor(
    private readonly files: GitReadFiles,
    private readonly guard: () => void,
  ) {}
  async #capture(path: string, optional = true): Promise<Buffer | undefined> {
    this.guard();
    if (this.#captured.has(path)) return this.#captured.get(path);
    if (++this.#entries > 10_000) throw new Error("普通Git元数据超过10000条目");
    const bytes = await this.files.capture(path, optional);
    this.#captured.set(path, bytes);
    return bytes;
  }
  async #copy(path: string, target: string, optional = true): Promise<Buffer | undefined> {
    const bytes = await this.#capture(path, optional);
    if (bytes !== undefined) await this.files.write(target, bytes);
    return bytes;
  }
  async #refs(root: string, target: string, depth = 0): Promise<void> {
    if (depth > 64) throw new Error("普通Git refs目录深度超过64");
    for (const entry of await this.files.list(root)) {
      this.guard();
      if (++this.#entries > 10_000) throw new Error("普通Git refs超过10000条目");
      const path = join(root, entry.name),
        output = target + "/" + entry.name;
      if (entry.directory) await this.#refs(path, output, depth + 1);
      else await this.#copy(path, output, false);
    }
  }
  async #tables(root: GitRefRoot, target: string): Promise<void> {
    root.assert();
    const list = await this.#copy(
      join(root.path, "reftable", "tables.list"),
      target + "/reftable/tables.list",
    );
    if (list === undefined) return;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(list);
    if (!text.endsWith("\n") || text.includes("\0")) throw new Error("原reftable列表不完整");
    const seen = new Set<string>();
    for (const name of text.slice(0, -1).split("\n")) {
      if (name === "") continue;
      if (
        seen.has(name) ||
        name === "." ||
        name === ".." ||
        /[\\/\x00-\x1f\x7f]/u.test(name) ||
        Buffer.byteLength(name) > 4096
      )
        throw new Error("原reftable列表包含无效或重复名字");
      seen.add(name);
      await this.#copy(join(root.path, "reftable", name), target + "/reftable/" + name, false);
    }
    root.assert();
  }
  async prepare(context: GitRepositoryContext, current: string, refs: string): Promise<void> {
    const layout = context.layout,
      format = context.format.objectFormat;
    await this.files.directory("common/objects");
    await this.files.directory("common/refs");
    await this.files.directory(current);
    await this.#copy(join(layout.gitDir, "HEAD"), current + "/HEAD", false);
    const index = await this.#copy(join(layout.gitDir, "index"), current + "/index");
    if (index !== undefined) {
      const parsed = parseCapturedGitIndex(index, format);
      if (parsed.sharedOID !== null) {
        const name = "sharedindex." + parsed.sharedOID;
        const shared = await this.#copy(join(layout.gitDir, name), current + "/" + name, false);
        if (shared === undefined) throw new Error("split-index原共享来源缺失");
        const base = parseCapturedGitIndex(shared, format);
        if (
          base.sharedOID !== null ||
          base.checksum !== "verified" ||
          shared.subarray(-(format === "sha1" ? 20 : 32)).toString("hex") !== parsed.sharedOID
        )
          throw new Error("split-index原共享checksum或后继来源未确认");
      }
    }
    await this.#copy(
      join(layout.gitDir, "info", "sparse-checkout"),
      current + "/info/sparse-checkout",
    );
    for (const path of ["shallow", "info/grafts", "info/attributes"])
      await this.#copy(join(layout.commonDir, path), "common/" + path);
    const commonRefs = context.refRoots.common,
      currentRefs = context.refRoots.current;
    const currentRefTarget =
      currentRefs.path === commonRefs.path ? refs : refs + "/worktrees/" + basename(layout.gitDir);
    await this.files.directory(refs);
    if (context.format.refStorage === "files") {
      await this.files.directory(refs + "/refs");
      await this.#copy(join(commonRefs.path, "packed-refs"), refs + "/packed-refs");
      await this.#refs(join(commonRefs.path, "refs"), refs + "/refs");
      if (currentRefs.path !== commonRefs.path)
        await this.#refs(join(currentRefs.path, "refs"), currentRefTarget + "/refs");
    } else {
      await this.#tables(commonRefs, refs);
      if (currentRefs.path !== commonRefs.path) await this.#tables(currentRefs, currentRefTarget);
    }
    if (current !== "common")
      await this.files.write(current + "/commondir", Buffer.from("../..\n"));
    for (const name of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "BISECT_LOG",
      "AUTO_MERGE",
    ])
      await this.#copy(join(layout.gitDir, name), current + "/" + name);
    this.guard();
  }
}
