import { gitMetadataReadDenied, type GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import { basename, isAbsolute, join, relative, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { contains } from "./read-boundary.js";

import type {
  GitMetadataDescriptor,
  GitRefRoot,
  GitRefRoots,
  GitWorktreeLayout,
} from "./hunt-git-context.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { GitSourceLayout } from "./hunt-snapshot-layout.js";

type RouteRefs = {
  guard: () => void;
  checkName: (bytes: Buffer, onelevel: boolean) => Promise<boolean>;
};

/** One actual owner mints fixed descriptors after native refname validation. */
export class HuntGitMetadataRoutes {
  readonly #issued = new Set<GitMetadataDescriptor>();
  readonly #descriptors = new Map<string, GitMetadataDescriptor>();
  readonly #others = new Map<string, Promise<GitRefRoot>>();
  readonly #roots = new Set<GitRefRoot>();
  constructor(
    private readonly refs: RouteRefs,
    readonly layout: GitSourceLayout,
    readonly format: GitRepositoryFormat,
    readonly roots: GitRefRoots,
    private readonly policy?: GitMetadataPolicy,
  ) {
    this.#roots.add(roots.common);
    this.#roots.add(roots.current);
  }

  assertCurrent(descriptor: GitMetadataDescriptor): void {
    this.refs.guard();
    if (!this.#issued.has(descriptor) || descriptor.source !== this.layout)
      throw new Error("metadata描述符并非同Git实际固定来源");
  }

  assert(descriptor: GitMetadataDescriptor): void {
    this.assertCurrent(descriptor);
    this.roots.assert();
  }

  #fixed(
    purpose: GitMetadataDescriptor["purpose"],
    sourcePath: string,
    privatePath: string,
    allowDirectory: boolean,
  ): GitMetadataDescriptor {
    this.refs.guard();
    const key = purpose + "\0" + sourcePath + "\0" + privatePath;
    const cached = this.#descriptors.get(key);
    if (cached !== undefined) return cached;
    if (this.#descriptors.size >= 100_000) throw new Error("metadata固定描述符超过10万预算");
    const descriptor = Object.freeze({
      purpose,
      sourcePath,
      privatePath,
      allowDirectory,
      source: this.layout,
    });
    this.#descriptors.set(key, descriptor);
    this.#issued.add(descriptor);
    return descriptor;
  }

  assertTarget(descriptor: GitMetadataDescriptor, physical: string): void {
    this.assert(descriptor);
    // Exact ancestor .gitignore routes were already admitted by ignore(); redirects gain no grant.
    if (descriptor.purpose === "ignore" && physical === descriptor.sourcePath) return;
    const allowed = [
      this.layout.sourceRoot,
      this.layout.gitDir,
      this.layout.commonDir,
      ...[...this.#roots].map((root) => root.path),
    ];
    if (
      !allowed.some((root) =>
        contains(filesystemPathKey(root), filesystemPathKey(physical), true),
      ) &&
      !(descriptor.purpose === "excludes" && this.policy?.allows(physical))
    )
      throw new Error("原metadata link目标超已授权来源范围", {
        cause: { reason: "metadata-link-read-scope-required" },
      });
  }

  setupHead(): GitMetadataDescriptor {
    const current =
      this.layout.gitDir === this.layout.commonDir
        ? "common"
        : "common/worktrees/" + basename(this.layout.gitDir);
    return this.#fixed("head", this.layout.headPath, current + "/HEAD", true);
  }

  index(): GitMetadataDescriptor {
    const current =
      this.layout.gitDir === this.layout.commonDir
        ? "common"
        : "common/worktrees/" + basename(this.layout.gitDir);
    return this.#fixed("index", this.layout.indexPath, current + "/index", false);
  }

  sharedIndex(oid: string): GitMetadataDescriptor {
    const width = this.format.objectFormat === "sha1" ? 40 : 64;
    if (oid.length !== width || !/^[0-9a-f]+$/.test(oid) || /^0+$/.test(oid))
      throw new Error("原shared index派生OID与实际format不一致");
    const current =
      this.layout.gitDir === this.layout.commonDir
        ? "common"
        : "common/worktrees/" + basename(this.layout.gitDir);
    return this.#fixed(
      "shared-index",
      join(this.layout.gitDir, "sharedindex." + oid),
      current + "/sharedindex." + oid,
      false,
    );
  }

  objectMap(): GitMetadataDescriptor {
    if (this.format.compatObjectFormat === null) throw new Error("object-map缺原compat实际format");
    return this.#fixed(
      "object-map",
      join(this.layout.commonDir, "objects", "loose-object-idx"),
      "common/objects/loose-object-idx",
      false,
    );
  }

  exclude(): GitMetadataDescriptor {
    return this.#fixed(
      "exclude",
      join(this.layout.commonDir, "info", "exclude"),
      "common/info/exclude",
      true,
    );
  }

  excludes(path: string): GitMetadataDescriptor {
    if (
      !isAbsolute(path) ||
      path.includes("\0") ||
      Buffer.byteLength(path) > 4096 ||
      (![this.layout.sourceRoot, this.layout.gitDir, this.layout.commonDir].some((root) =>
        contains(filesystemPathKey(root), filesystemPathKey(path), true),
      ) &&
        !this.policy?.allows(path))
    )
      throw gitMetadataReadDenied(path, "excludes");
    return this.#fixed("excludes", path, "common/codant-excludes/global-ignore", true);
  }

  ignore(worktree: GitWorktreeLayout, directory: string): GitMetadataDescriptor {
    worktree.assert();
    if (
      worktree.source !== this.layout ||
      worktree.root === null ||
      directory.includes("\0") ||
      (directory !== "" &&
        directory
          .split("/")
          .some((part) => part === "" || part === "." || part === ".." || part.includes(sep)))
    )
      throw new Error("原perdir ignore缺真实已签worktree固定目录");
    const parent = join(worktree.root, ...directory.split("/").filter(Boolean));
    if (
      !contains(this.layout.sourceRoot, parent, true) &&
      !contains(parent, this.layout.sourceRoot, true)
    )
      throw new Error("原perdir ignore不在已批准source subtree/精确祖先链");
    return this.#fixed(
      "ignore",
      join(parent, ".gitignore"),
      "worktree/" + (directory === "" ? "" : directory + "/") + ".gitignore",
      true,
    );
  }

  nestedMarker(worktree: GitWorktreeLayout, repositoryPath: string): GitMetadataDescriptor {
    this.ignore(worktree, repositoryPath); // Same already-issued actual worktree coordinates and read scope.
    const root = worktree.root;
    if (root === null) throw new Error("原nested marker缺已签实际工作树根");
    const directory = join(root, ...repositoryPath.split("/"));
    return this.#fixed(
      "nested-marker",
      join(directory, ".git"),
      "worktree/" + repositoryPath + "/.git",
      true,
    );
  }

  nestedHead(marker: GitMetadataDescriptor, gitDir: string): GitMetadataDescriptor {
    this.assertCurrent(marker);
    if (
      marker.purpose !== "nested-marker" ||
      !isAbsolute(gitDir) ||
      gitDir.includes("\0") ||
      Buffer.byteLength(gitDir) > 4096
    )
      throw new Error("原nested HEAD缺同已签marker路径");
    this.assertTarget(marker, gitDir);
    return this.#fixed("nested-head", join(gitDir, "HEAD"), marker.privatePath + "/HEAD", true);
  }

  nestedRecognition(
    marker: GitMetadataDescriptor,
    directory: string,
    name: "commondir" | "objects" | "refs",
  ): GitMetadataDescriptor {
    this.assertCurrent(marker);
    if (
      marker.purpose !== "nested-marker" ||
      !isAbsolute(directory) ||
      directory.includes("\0") ||
      Buffer.byteLength(directory) > 4096 ||
      !["commondir", "objects", "refs"].includes(name)
    )
      throw new Error("原nested recognition缺同固定marker与签名路径");
    this.assertTarget(marker, directory);
    return this.#fixed(
      name === "commondir" ? "nested-commondir" : "nested-signature",
      join(directory, name),
      marker.privatePath + "/" + name,
      true,
    );
  }

  packed(): GitMetadataDescriptor {
    return this.#fixed(
      "packed-refs",
      join(this.roots.common.path, "packed-refs"),
      this.roots.common.privatePath + "/packed-refs",
      false,
    );
  }

  tableList(root: GitRefRoot): GitMetadataDescriptor {
    this.#root(root);
    return this.#fixed(
      "table-list",
      join(root.path, "reftable", "tables.list"),
      root.privatePath + "/reftable/tables.list",
      false,
    );
  }

  table(root: GitRefRoot, raw: Buffer): GitMetadataDescriptor {
    this.#root(root);
    const name = this.#pathText(raw);
    if (name === "." || name === ".." || name.includes("/") || name.includes("\\"))
      throw new Error("原tables.list表名不能越过同固定stack");
    return this.#fixed(
      "table",
      join(root.path, "reftable", name),
      root.privatePath + "/reftable/" + name,
      false,
    );
  }

  #pathText(bytes: Buffer): string {
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length === 0 ||
      bytes.length > 4096 ||
      bytes.includes(0) ||
      !Buffer.from(bytes.toString("utf8")).equals(bytes)
    )
      throw new Error("原Git路径不能无损表达为宿主argv/4KiB路径");
    return bytes.toString("utf8");
  }

  #currentName(name: string): boolean {
    return (
      /^[A-Z_-]*$/u.test(name) ||
      name.startsWith("refs/worktree/") ||
      name.startsWith("refs/bisect/") ||
      name.startsWith("refs/rewritten/")
    );
  }

  #root(root: GitRefRoot): void {
    this.refs.guard();
    if (!this.#roots.has(root)) throw new Error("ref root不是同原Snapshot实际路由能力");
    root.assert();
  }

  async reference(raw: Buffer): Promise<{ descriptor: GitMetadataDescriptor; root: GitRefRoot }> {
    this.refs.guard();
    if (!(await this.refs.checkName(raw, true))) throw new Error("同可信Git拒绝实际symbolic目标");
    const name = this.#pathText(raw);
    let bare = name,
      root = this.roots.common;
    if (name.startsWith("worktrees/")) {
      const remainder = name.slice(10),
        slash = remainder.indexOf("/");
      if (slash === -1) throw new Error("原跨worktree ref缺实际bare ref");
      const candidate = remainder.slice(slash + 1);
      if (this.#currentName(candidate)) {
        const worktree = remainder.slice(0, slash);
        if (
          worktree === "" ||
          worktree === "." ||
          worktree === ".." ||
          worktree.includes("\\") ||
          worktree.includes("\0")
        )
          throw new Error("原worktree路由名称越界");
        let original = this.#others.get(worktree);
        if (original === undefined) {
          original = this.roots.other(worktree);
          this.#others.set(worktree, original);
        }
        root = await original;
        this.#roots.add(root);
        bare = candidate;
      }
    } else if (name.startsWith("main-worktree/") && this.#currentName(name.slice(14))) {
      bare = name.slice(14);
      root = this.roots.common;
    } else if (this.#currentName(name)) root = this.roots.current;
    this.#root(root);
    return {
      descriptor: this.#fixed(
        bare === "HEAD" ? "head" : "reference",
        join(root.path, ...bare.split("/")),
        root.privatePath + "/" + bare,
        true,
      ),
      root,
    };
  }

  blockingAncestor(descriptor: GitMetadataDescriptor, path: string): GitMetadataDescriptor {
    this.assert(descriptor);
    if (!descriptor.sourcePath.startsWith(path + sep))
      throw new Error("ENOTDIR blocking不是真实路径祖先");
    const allowed = ["reference", "head", "exclude", "ignore", "excludes"];
    if (!allowed.includes(descriptor.purpose))
      throw new Error("ENOTDIR blocking缺已批准fixed依赖purpose");
    const tail = relative(path, descriptor.sourcePath).split(sep);
    const privateParts = descriptor.privatePath.split("/");
    if (
      tail.length === 0 ||
      tail.some((part) => part === "" || part === "." || part === "..") ||
      tail.length >= privateParts.length
    )
      throw new Error("原blocking缺同固定路由祖先深度");
    const privatePath = privateParts.slice(0, -tail.length).join("/");
    if (
      privatePath === "" ||
      privatePath === "common" ||
      privatePath === "worktree" ||
      privatePath === "refs"
    )
      throw new Error("原blocking不能覆盖同私有root");
    return this.#fixed(
      descriptor.purpose === "head" ? "reference" : descriptor.purpose,
      path,
      privatePath,
      false,
    );
  }
}
