import { gitMetadataReadDenied } from "../sandbox/git-metadata-policy.js";
import { lstatSync, realpath as callbackRealpath } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

import { filesystemPathKey } from "../platform.js";
import type { HuntGit } from "./hunt-git.js";
import type {
  GitInputSource,
  GitConfigSource,
  GitInputPurpose,
  GitInputProof,
  GitInputVersion,
  GitConfigProof,
  CapturedGitConfig,
  GitConfigCapture,
} from "./hunt-git-inputs.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import { contains } from "./read-boundary.js";
import { samePathRouteMetadata } from "./file-version.js";
import type { GitSourceLayout } from "./hunt-snapshot-layout.js";

// Bun's promise entry drops the drive-root separator; native retains canonical paths.
const realpath = promisify(callbackRealpath.native);

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type GitFileInput = {
  purpose: GitInputPurpose;
  bytes: Buffer;
  boundary: () => Promise<void>;
};
type SnapshotInputRefs = {
  readonly assertReadablePath?: (path: string) => void;
  readonly root: () => string | undefined;
  readonly physical: HuntSnapshotIO;
  readonly guard: () => void;
  readonly initialize: () => Promise<void>;
  readonly facts: (facts: BigIntStats) => Facts;
  readonly same: (original: Facts, current: Facts) => boolean;
  readonly version: (
    facts: Facts,
  ) => Pick<GitInputVersion, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;
  readonly metadata: (bytes: number) => void;
  readonly reserveSourceBytes: (bytes: number) => void;
  readonly file: (
    path: string,
    original: BigIntStats,
    input: GitFileInput,
  ) => Promise<NonNullable<GitInputProof["payload"]>>;
  readonly readConfig: (
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ) => Promise<{ bytes: number; sha256: string }>;
  readonly checkLayout: (layout?: GitSourceLayout) => Promise<void>;
  readonly record: (proof: GitInputProof | GitConfigProof) => Promise<void>;
  readonly beginRetain: () => void;
  readonly limits: Readonly<{ pathBytes: number; metadataBytes: number }>;
};

/** Metadata capture uses the original Snapshot IO, initialization and acceptance hooks. */
export class HuntSnapshotInputs {
  readonly #inputPurposes = new Set<GitInputPurpose>();
  readonly #inputDirectories = new Map<string, Facts>();
  #inputReservedBytes = 0;
  readonly #configCaptured = new Map<
    string,
    { origin: string; original: Promise<CapturedGitConfig> }
  >();
  readonly #configProofs = new Map<string, { proof: GitConfigProof; boundaryPath: string }>();

  constructor(private readonly refs: SnapshotInputRefs) {}

  reserveMetadataBytes(bytes: number): void {
    this.refs.guard();
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      this.#inputReservedBytes + bytes > this.refs.limits.metadataBytes
    )
      throw new Error("原Git布局/config/index累计32MiB输入预算耗尽，未截断");
    this.refs.reserveSourceBytes(bytes);
    this.#inputReservedBytes += bytes;
  }

  #inputVersion(facts: Facts): GitInputVersion {
    return {
      ...this.refs.version(facts),
      mode: String(facts.mode),
      uid: String(facts.uid),
      nlink: String(facts.nlink),
    };
  }

  async #inputBoundary(
    path: string,
    git: HuntGit,
    source: GitConfigSource,
    used?: Set<string>,
  ): Promise<void> {
    this.refs.guard();
    this.refs.assertReadablePath?.(path);
    const layout = git.assertConfigSourceCurrent(source);
    await this.refs.checkLayout(layout);
    if (source.sourceRoot !== this.refs.root()) throw new Error("原Git输入与同Snapshot源根不一致");
    let ancestor = dirname(path);
    for (;;) {
      const facts = await this.refs.physical.io(() => lstat(ancestor, { bigint: true }));
      const original = this.#inputDirectories.get(ancestor);
      if (
        !facts.isDirectory() ||
        facts.isSymbolicLink() ||
        (original !== undefined && !samePathRouteMetadata(original, facts)) ||
        filesystemPathKey(await this.refs.physical.io(() => realpath(ancestor))) !==
          filesystemPathKey(ancestor)
      )
        throw new Error("原Git metadata祖先实体、版本或边界变化");
      if (original === undefined) {
        this.refs.metadata(Buffer.byteLength(ancestor));
        this.#inputDirectories.set(ancestor, this.refs.facts(facts));
      }
      used?.add(ancestor);
      if (ancestor === dirname(ancestor)) break;
      ancestor = dirname(ancestor);
    }
  }

  captureConfig(
    git: HuntGit,
    source: GitConfigSource,
    include?: GitConfigCapture,
  ): Promise<CapturedGitConfig> {
    this.refs.guard();
    git.assertConfigSource(source);
    const edge = include !== undefined && "parent" in include ? include : undefined;
    const origin =
      include !== undefined && "worktree" in include
        ? git.describeConfigWorktree(source, include.worktree)
        : edge === undefined
          ? join(source.commonDir, "config")
          : git.describeConfigInclude(source, edge.parent, edge.row).origin;
    if (
      edge !== undefined &&
      !contains(source.sourceRoot, origin, false) &&
      !(
        git.completeConfigRows &&
        [source.gitDir, source.commonDir].some((root) => contains(root, origin, false))
      ) &&
      !git.metadataPolicy?.allows(origin)
    )
      throw gitMetadataReadDenied(origin, "include");
    this.refs.assertReadablePath?.(origin);
    const key = filesystemPathKey(origin);
    const cached = this.#configCaptured.get(key);
    if (cached !== undefined) {
      if (cached.origin !== origin) throw new Error("Git 配置原路径大小写别名冲突");
      return cached.original;
    }
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      await this.refs.initialize();
      const used = new Set<string>();
      if (edge !== undefined) await this.#configRoute(git, source, edge.parent, edge.row, used);
      let facts: BigIntStats | undefined,
        closest = origin;
      const absentPaths: string[] = [];
      for (;;) {
        this.refs.guard();
        try {
          const current = lstatSync(closest, { bigint: true });
          if (closest === origin) facts = current;
          break;
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
            throw error;
          absentPaths.push(closest);
          const parent = dirname(closest);
          if (parent === closest) throw new Error("Git 配置缺失路径没有已知存在祖先");
          closest = parent;
        }
      }
      const boundaryPath = facts === undefined ? join(closest, ".input-root") : origin;
      const boundary = async (): Promise<void> => {
        if (edge !== undefined) await this.#configRoute(git, source, edge.parent, edge.row, used);
        await this.#inputBoundary(boundaryPath, git, source, used);
      };
      await boundary();
      let bytes = Buffer.alloc(0),
        digest: { bytes: number; sha256: string } | undefined;
      if (facts !== undefined) {
        if (
          !facts.isFile() ||
          facts.isSymbolicLink() ||
          facts.size < 0n ||
          facts.size + BigInt(this.#inputReservedBytes) > BigInt(this.refs.limits.metadataBytes)
        )
          throw new Error("原配置类型或累计32MiB输入预算未确认");
        this.reserveMetadataBytes(Number(facts.size));
        bytes = Buffer.alloc(Number(facts.size));
        digest = await this.refs.readConfig(origin, facts, bytes, boundary);
      } else {
        await boundary();
        for (const missing of absentPaths) {
          this.refs.guard();
          try {
            lstatSync(missing, { bigint: true });
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
            throw error;
          }
          throw new Error("Git 配置原缺失路径已出现");
        }
        try {
          lstatSync(origin, { bigint: true });
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
            throw error;
          const proof: GitConfigProof = {
            kind: "git-config-input",
            origin,
            present: false,
            bytes: 0,
            sha256: null,
            ancestors: [...used].map((path) => {
              const original = this.#inputDirectories.get(path);
              if (original === undefined) throw new Error("原配置祖先事实未登记");
              return { path, version: this.#inputVersion(original) };
            }),
            ramOnly: true,
            resourcesClosed: true,
            absentPaths,
          };
          this.refs.metadata(Buffer.byteLength(JSON.stringify(proof)));
          await this.refs.record(proof);
          this.#configProofs.set(origin, { proof, boundaryPath });
          return { source, proof, bytes };
        }
        throw new Error("原缺失配置已出现，不能保留缺失结论");
      }
      if (digest === undefined) throw new Error("原配置完整读取未确认");
      const proof: GitConfigProof = {
        kind: "git-config-input",
        origin,
        present: true,
        bytes: digest.bytes,
        sha256: digest.sha256,
        version: this.#inputVersion(facts),
        ancestors: [...used].map((path) => {
          const original = this.#inputDirectories.get(path);
          if (original === undefined) throw new Error("原配置祖先事实未登记");
          return { path, version: this.#inputVersion(original) };
        }),
        ramOnly: true,
        resourcesClosed: true,
      };
      this.refs.metadata(Buffer.byteLength(JSON.stringify(proof)));
      await this.refs.record(proof);
      this.#configProofs.set(origin, { proof, boundaryPath });
      return { source, proof, bytes };
    });
    this.#configCaptured.set(key, { origin, original });
    return original;
  }

  async #configRoute(
    git: HuntGit,
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
    used?: Set<string>,
  ): Promise<void> {
    const route = git.describeConfigInclude(source, parent, row);
    this.refs.assertReadablePath?.(route.origin);
    if (
      !contains(source.sourceRoot, route.origin, false) &&
      !(
        git.completeConfigRows &&
        [source.gitDir, source.commonDir].some((root) => contains(root, route.origin, false))
      ) &&
      !git.metadataPolicy?.allows(route.origin)
    )
      throw gitMetadataReadDenied(route.origin, "include");
    await this.#inputBoundary(parent.proof.origin, git, source, used);
    for (const literal of route.directories) {
      const canonical = resolve(literal);
      this.refs.assertReadablePath?.(canonical);
      if (
        !contains(source.sourceRoot, canonical, true) &&
        !(
          git.completeConfigRows &&
          [source.gitDir, source.commonDir].some((root) => contains(root, canonical, true))
        ) &&
        !parent.proof.ancestors.some(
          (ancestor) => filesystemPathKey(ancestor.path) === filesystemPathKey(canonical),
        )
      )
        throw new Error("Git include 中间路径超原已确认读取范围");
      this.refs.guard();
      let facts: BigIntStats;
      try {
        facts = lstatSync(literal, { bigint: true });
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          throw new Error("Git include 被折叠的原目录缺失，拒绝读取替代目标", {
            cause: { reason: "git-include-literal-absence-required" },
          });
        throw error;
      }
      if (
        !facts.isDirectory() ||
        facts.isSymbolicLink() ||
        filesystemPathKey(await this.refs.physical.io(() => realpath(literal))) !==
          filesystemPathKey(canonical)
      )
        throw new Error("Git include 被折叠的原目录或真实路由未确认");
      await this.#inputBoundary(join(canonical, ".input-root"), git, source, used);
    }
    if (route.directoryTarget) {
      this.refs.guard();
      try {
        const facts = lstatSync(route.origin, { bigint: true });
        if (!facts.isDirectory() || facts.isSymbolicLink())
          throw new Error("Git include 尾分隔符要求原目录，不能改读普通文件");
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
    }
  }

  verifyInclude(
    git: HuntGit,
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
  ): Promise<void> {
    this.refs.guard();
    git.assertConfigSource(source);
    this.refs.beginRetain();
    return Promise.resolve().then(async () => {
      await this.refs.initialize();
      await this.#configRoute(git, source, parent, row);
    });
  }

  verifyConfigs(git: HuntGit, source: GitConfigSource): Promise<void> {
    this.refs.guard();
    git.assertConfigSource(source);
    this.refs.beginRetain();
    return Promise.resolve().then(async () => {
      await this.refs.checkLayout();
      for (const [path, original] of this.#inputDirectories) {
        this.refs.guard();
        const current = lstatSync(path, { bigint: true });
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          !samePathRouteMetadata(original, current) ||
          filesystemPathKey(await this.refs.physical.io(() => realpath(path))) !==
            filesystemPathKey(path)
        )
          throw new Error("Git 配置原祖先或路径义务终核变化");
      }
      for (const [origin, { proof, boundaryPath }] of this.#configProofs) {
        this.refs.guard();
        this.refs.assertReadablePath?.(boundaryPath);
        if (source.sourceRoot !== this.refs.root())
          throw new Error("原Git输入与同Snapshot源根不一致");
        if (proof.present) {
          this.refs.guard();
          const facts = lstatSync(origin, { bigint: true });
          if (
            !facts.isFile() ||
            facts.isSymbolicLink() ||
            JSON.stringify(this.#inputVersion(facts)) !== JSON.stringify(proof.version)
          )
            throw new Error("Git 配置原文件版本终核变化");
        } else {
          for (const missing of proof.absentPaths ?? [origin]) {
            this.refs.guard();
            try {
              lstatSync(missing, { bigint: true });
            } catch (error) {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
              throw error;
            }
            throw new Error("Git 配置原缺失路径终核变化");
          }
        }
      }
      // Recheck the end watermark after asynchronous canonical-path/ownership reads.
      for (const [path, original] of this.#inputDirectories) {
        this.refs.guard();
        const current = lstatSync(path, { bigint: true });
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          !samePathRouteMetadata(original, current)
        )
          throw new Error("Git 配置原祖先结束水位变化");
      }
      git.assertConfigSource(source);
    });
  }

  retain(
    git: HuntGit,
    source: GitInputSource,
    purpose: GitInputPurpose,
    sharedOID?: string,
  ): Promise<{ proof: GitInputProof; bytes: Buffer }> {
    this.refs.guard();
    git.assertInputSource(source);
    if (
      !["head", "index", "shared-index"].includes(purpose) ||
      this.#inputPurposes.has(purpose) ||
      (purpose === "shared-index" &&
        !new RegExp("^[a-f0-9]{" + (source.objectFormat === "sha1" ? 40 : 64) + "}$").test(
          sharedOID ?? "",
        )) ||
      (purpose !== "shared-index" && sharedOID !== undefined)
    )
      throw new Error("原Git输入purpose/OID无效或不得重捕获");
    this.#inputPurposes.add(purpose);
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      await this.refs.initialize();
      await this.#inputBoundary(join(source.commonDir, ".input-root"), git, source);
      const candidates =
        purpose === "head"
          ? [source.headPath]
          : purpose === "index"
            ? [source.indexPath]
            : [
                ...new Set([
                  join(source.gitDir, "sharedindex." + sharedOID),
                  join(dirname(source.indexPath), "sharedindex." + sharedOID),
                ]),
              ];
      let path = candidates[0] as string,
        facts: BigIntStats | undefined;
      const absentPaths: string[] = [];
      for (const candidate of candidates) {
        path = candidate;
        if (!isAbsolute(path) || Buffer.byteLength(path) > this.refs.limits.pathBytes)
          throw new Error("原Git metadata路径超界");
        await this.#inputBoundary(path, git, source);
        this.refs.guard();
        try {
          facts = lstatSync(path, { bigint: true });
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
            throw error;
          absentPaths.push(path);
        }
        if (facts !== undefined) break;
      }
      let bytes = Buffer.alloc(0),
        payload: GitInputProof["payload"];
      if (facts !== undefined) {
        if (
          !facts.isFile() ||
          facts.isSymbolicLink() ||
          facts.size < 0n ||
          facts.size + BigInt(this.#inputReservedBytes) > BigInt(this.refs.limits.metadataBytes)
        )
          throw new Error("原Git metadata类型或累计32MiB预算未确认");
        this.reserveMetadataBytes(Number(facts.size));
        bytes = Buffer.alloc(Number(facts.size));
        payload = await this.refs.file(path, facts, {
          purpose,
          bytes,
          boundary: () => this.#inputBoundary(path, git, source),
        });
      }
      for (const absent of absentPaths) {
        await this.#inputBoundary(absent, git, source);
        this.refs.guard();
        try {
          lstatSync(absent, { bigint: true });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
          throw error;
        }
        throw new Error("原Git缺失输入已出现，不能保留缺失结论");
      }
      const proof: GitInputProof = {
        kind: "git-input-entry",
        purpose,
        path,
        present: facts !== undefined,
        absentPaths: [...absentPaths],
        ancestors: [...this.#inputDirectories].map(([path, facts]) => ({
          path,
          version: this.#inputVersion(facts),
        })),
        ...(facts === undefined ? {} : { version: this.#inputVersion(facts) }),
        ...(payload === undefined ? {} : { payload }),
        resourcesClosed: true,
      };
      await this.refs.record(proof);
      return { proof, bytes };
    });
    return original;
  }
}
