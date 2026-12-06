import { createHash } from "node:crypto";
import { constants, lstatSync, readlinkSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { access, lstat, open, readlink, realpath } from "node:fs/promises";
import { getSystemErrorMap } from "node:util";
import { dirname, isAbsolute } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { samePathRouteMetadata } from "./file-version.js";
import type { HuntGit } from "./hunt-git.js";
import type { GitInputVersion } from "./hunt-git-inputs.js";
import type {
  CapturedGitMetadata,
  GitMetadataDescriptor,
  GitMetadataProof,
} from "./hunt-git-context.js";
import type { FileHandle } from "node:fs/promises";
import type { GitIgnoreReadFailure, HuntSnapshotIO } from "./hunt-snapshot-io.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
type MetadataRefs = {
  assertReadablePath?: (path: string) => void;
  physical: HuntSnapshotIO;
  initialize: () => Promise<void>;
  guard: () => void;
  metadata: (bytes: number) => void;
  reserve: (bytes: number) => void;
  facts: (facts: BigIntStats) => Facts;
  same: (before: Facts, after: Facts) => boolean;
  read: (
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ) => Promise<{ bytes: number; sha256: string }>;
  record: (proof: GitMetadataProof) => Promise<void>;
  beginRetain: () => void;
};

/** Fixed original descriptors borrow Snapshot FD/first-close/RAM budgets; no ref parser lives here. */
export class HuntSnapshotMetadata {
  readonly #systemErrors = getSystemErrorMap();
  readonly #registered = new Set<CapturedGitMetadata>();
  readonly #captured = new Map<
    string,
    {
      descriptor: GitMetadataDescriptor;
      original: Promise<CapturedGitMetadata>;
    }
  >();
  constructor(private readonly refs: MetadataRefs) {}

  capture(git: HuntGit, descriptor: GitMetadataDescriptor): Promise<CapturedGitMetadata> {
    this.refs.guard();
    git.assertMetadataDescriptor(descriptor);
    let key = filesystemPathKey(descriptor.sourcePath),
      cached = this.#captured.get(key);
    // Git may use the very same file for info/exclude and core.excludesFile.
    // Each issued route still needs its own private mapping, proof and capture budget.
    if (
      cached !== undefined &&
      cached.descriptor.sourcePath === descriptor.sourcePath &&
      cached.descriptor.source === descriptor.source &&
      cached.descriptor.allowDirectory === descriptor.allowDirectory &&
      ((cached.descriptor.purpose === "exclude" && descriptor.purpose === "excludes") ||
        (cached.descriptor.purpose === "excludes" && descriptor.purpose === "exclude"))
    ) {
      git.assertMetadataDescriptor(cached.descriptor);
      key += "\0" + descriptor.purpose;
      cached = this.#captured.get(key);
    }
    if (cached !== undefined) {
      git.assertMetadataDescriptor(cached.descriptor);
      if (
        cached.descriptor.sourcePath !== descriptor.sourcePath ||
        cached.descriptor.source !== descriptor.source ||
        cached.descriptor.allowDirectory !== descriptor.allowDirectory ||
        cached.descriptor.purpose !== descriptor.purpose ||
        (cached.descriptor.privatePath !== descriptor.privatePath &&
          descriptor.purpose !== "nested-signature")
      )
        throw new Error("原metadata capture路由别名冲突");
      // Only the same original nested signature may serve multiple fixed private markers.
      // Its existing promise and version/access/negative facts remain the sole capture.
      return cached.original;
    }
    if (this.#captured.size >= 100_000) throw new Error("原metadata descriptor超过10万预算");
    this.refs.beginRetain();
    const original = Promise.resolve()
      .then(() => this.#capture(git, descriptor))
      .then((captured) => {
        this.#registered.add(captured);
        return captured;
      });
    this.#captured.set(key, { descriptor, original });
    return original;
  }

  assertCaptured(captured: CapturedGitMetadata): void {
    this.refs.guard();
    if (!this.#registered.has(captured))
      throw new Error("metadata并非同原Snapshot已完成capture能力");
    captured.assert();
  }

  async #readIgnore(
    path: string,
    facts: BigIntStats,
    boundary: () => Promise<void>,
  ): Promise<{ bytes: Buffer; sha256: string } | { failure: GitIgnoreReadFailure }> {
    await boundary();
    const opened = await this.refs.physical.acquireOptionalIgnore(path, () =>
      open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
    );
    if (opened.kind === "unreadable") return { failure: opened.failure };
    const held = opened.held,
      file = held.handle as FileHandle;
    let failure: unknown;
    try {
      const stat = await this.refs.physical.io(async () => {
        try {
          return {
            kind: "present" as const,
            facts: await file.stat({ bigint: true }),
          };
        } catch (error) {
          const observed = this.refs.physical.systemFailure(error, "fstat");
          if (observed === undefined) throw error;
          return { kind: "unreadable" as const, failure: observed };
        }
      });
      if (stat.kind === "unreadable") return { failure: stat.failure };
      if (!stat.facts.isFile() || !this.refs.same(this.refs.facts(facts), stat.facts))
        throw new Error("原ignore成功fstat实体版本不匹配");
      this.refs.reserve(Number(facts.size));
      const bytes = Buffer.alloc(Number(facts.size));
      const buffer = Buffer.alloc(64 * 1024),
        hash = createHash("sha256");
      let used = 0;
      for (;;) {
        await boundary();
        const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
        const current = await this.refs.physical.io(() => file.stat({ bigint: true }));
        if (
          named.isSymbolicLink() ||
          !this.refs.same(this.refs.facts(facts), named) ||
          !this.refs.same(this.refs.facts(facts), current)
        )
          throw new Error("原ignore成功stat之后实体或版本变化");
        const size = Math.min(buffer.length, bytes.length + 1 - used);
        const { bytesRead } = await this.refs.physical.io(() => file.read(buffer, 0, size, used));
        if (
          !Number.isSafeInteger(bytesRead) ||
          bytesRead < 0 ||
          bytesRead > size ||
          used + bytesRead > bytes.length
        )
          throw new Error("原ignore read完整长度未确认");
        if (bytesRead === 0) break;
        bytes.set(buffer.subarray(0, bytesRead), used);
        hash.update(buffer.subarray(0, bytesRead));
        used += bytesRead;
      }
      await boundary();
      const end = await this.refs.physical.io(() => file.stat({ bigint: true }));
      const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (
        BigInt(used) !== facts.size ||
        !this.refs.same(this.refs.facts(facts), end) ||
        named.isSymbolicLink() ||
        !this.refs.same(this.refs.facts(facts), named)
      )
        throw new Error("原ignore读后实体或完整版本变化");
      return { bytes, sha256: hash.digest("hex") };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "原ignore读取/首次close未确认",
        );
      }
    }
  }

  async #checkFailure(path: string, original: GitIgnoreReadFailure): Promise<void> {
    const opened = await this.refs.physical.acquireOptionalIgnore(path, () =>
      open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
    );
    let actual: GitIgnoreReadFailure | undefined;
    if (opened.kind === "unreadable") actual = opened.failure;
    else {
      const held = opened.held;
      let failure: unknown;
      try {
        if (original.phase === "fstat") {
          actual = await this.refs.physical.io(async () => {
            try {
              await (held.handle as FileHandle).stat({ bigint: true });
              return undefined;
            } catch (error) {
              const known = this.refs.physical.systemFailure(error, "fstat");
              if (known === undefined) throw error;
              return known;
            }
          });
        }
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (error) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), error],
            "原ignore失败事实终核首次close未确认",
          );
        }
      }
    }
    if (
      actual?.phase !== original.phase ||
      actual.code !== original.code ||
      actual.errno !== original.errno
    )
      throw new Error("原ignore open/fstat失败事实发生变化");
  }

  async check(): Promise<void> {
    for (const cap of this.#registered) {
      this.assertCaptured(cap);
      await cap.check();
    }
  }

  async #capture(git: HuntGit, descriptor: GitMetadataDescriptor): Promise<CapturedGitMetadata> {
    await this.refs.initialize();
    const named = descriptor.sourcePath;
    this.refs.assertReadablePath?.(named);
    if (!isAbsolute(named) || named.includes("\0") || Buffer.byteLength(named) > 4096)
      throw new Error("原metadata固定绝对路径超4KiB");
    const facts = new Map<string, { value: Facts; target?: Buffer }>();
    const negative: Array<{ path: string; code: "ENOENT" | "ENOTDIR" }> = [];
    let readFailure: GitIgnoreReadFailure | undefined;
    let signatureAccess: GitMetadataProof["access"];
    let signatureDirectory = false;
    const checkAccess = (): Promise<{ code: string | null; errno: number | null }> => {
      this.refs.guard();
      git.assertMetadataDescriptorCurrent(descriptor);
      return this.refs.physical.io(() =>
        access(named, constants.X_OK).then(
          () => ({ code: null, errno: null }),
          (error: unknown) => {
            if (
              !(error instanceof Error) ||
              !("errno" in error) ||
              typeof error.errno !== "number" ||
              !Number.isInteger(error.errno) ||
              error.errno >= 0 ||
              !("code" in error) ||
              !("syscall" in error) ||
              error.syscall !== "access" ||
              !("path" in error) ||
              error.path !== named ||
              this.#systemErrors.get(error.errno)?.[0] !== error.code
            )
              throw error;
            return { code: String(error.code), errno: error.errno };
          },
        ),
      );
    };
    let bytes: Buffer = Buffer.alloc(0),
      state: GitMetadataProof["state"] = "absent";
    const inspect = async (path: string): Promise<BigIntStats | undefined> => {
      this.refs.guard();
      this.refs.assertReadablePath?.(path);
      git.assertMetadataDescriptorCurrent(descriptor);
      const observed = await this.refs.physical.io(async () => {
        try {
          return {
            kind: "present" as const,
            facts: await lstat(path, { bigint: true }),
          };
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            (error.code !== "ENOENT" && error.code !== "ENOTDIR")
          )
            throw error;
          const code: "ENOENT" | "ENOTDIR" = error.code;
          return { kind: "negative" as const, code };
        }
      });
      if (observed.kind === "negative") {
        negative.push({ path, code: observed.code });
        this.refs.metadata(Buffer.byteLength(path));
        return undefined;
      }
      const value = observed.facts;
      this.refs.metadata(Buffer.byteLength(path));
      const record: { value: Facts; target?: Buffer } = {
        value: this.refs.facts(value),
      };
      facts.set(path, record);
      if (value.isSymbolicLink()) {
        record.target = await this.refs.physical.io(() => readlink(path, { encoding: "buffer" }));
        if (record.target.length > 4096) throw new Error("原metadata link文本超4KiB");
        this.refs.metadata(record.target.length);
        const after = await this.refs.physical.io(() => lstat(path, { bigint: true }));
        if (!this.refs.same(record.value, after))
          throw new Error("原metadata link读取期间版本变化");
      }
      return value;
    };
    // Inspect ancestors first: lstat follows intermediate links even when its final component is no-follow.
    const ancestors: string[] = [];
    for (let parent = dirname(named); ; parent = dirname(parent)) {
      ancestors.push(parent);
      if (parent === dirname(parent)) break;
    }
    for (const parent of ancestors.reverse()) {
      const observed = await inspect(parent);
      if (observed?.isSymbolicLink()) {
        const canonical = await this.refs.physical.io(() => realpath(parent));
        git.assertMetadataTargetPath(descriptor, canonical);
        const target = await inspect(canonical);
        if (target === undefined) throw new Error("原metadata祖先link实际目标缺失");
        await this.refs.physical.io(() =>
          git.authorizeMetadataTarget(descriptor, canonical, target),
        );
      }
    }
    const sourceVersion = await inspect(named);
    const assert = (): void => {
      this.refs.guard();
      git.assertMetadataDescriptorCurrent(descriptor);
      const deadline = Date.now() + 30_000;
      for (const [path, original] of facts) {
        this.refs.guard();
        git.assertMetadataDescriptorCurrent(descriptor);
        if (Date.now() >= deadline) throw new Error("原metadata终核30秒预算耗尽");
        const current = lstatSync(path, { bigint: true });
        if (
          !samePathRouteMetadata(original.value, current) ||
          (original.target !== undefined &&
            !original.target.equals(readlinkSync(path, { encoding: "buffer" })))
        )
          throw new Error("原metadata实体、版本或link文本变化");
      }
      for (const missing of negative) {
        this.refs.guard();
        if (Date.now() >= deadline) throw new Error("原metadata negative终核30秒预算耗尽");
        try {
          lstatSync(missing.path, { bigint: true });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === missing.code) continue;
          throw error;
        }
        throw new Error("原metadata negative路径已变化");
      }
    };
    assert();
    let digest: string | null = null;
    if (sourceVersion !== undefined) {
      if (sourceVersion.isDirectory()) {
        if (!descriptor.allowDirectory) throw new Error("原metadata要求普通文件，实际为目录");
        state = "directory";
        signatureDirectory = true;
      } else {
        let physical = named,
          fileFacts = sourceVersion;
        if (sourceVersion.isSymbolicLink()) {
          const target = facts.get(named)?.target;
          if (target === undefined) throw new Error("原metadata link缺真实文本");
          // This exact files-backend normalization is admitted only by the same native check-ref-format.
          if (descriptor.purpose === "head" || descriptor.purpose === "reference") {
            if (
              target.subarray(0, 5).equals(Buffer.from("refs/")) &&
              (await git.checkCapturedReferenceName(target, false))
            ) {
              bytes = Buffer.from(target);
              state = "symbolic-ref";
            }
          }
          if (state !== "symbolic-ref") {
            if (descriptor.purpose === "ignore" || descriptor.purpose === "nested-head") {
              bytes = Buffer.from(target);
              this.refs.reserve(bytes.length);
              state = "nofollow";
            } else {
              // The common canonical branch authorizes the target before any target metadata probe.
            }
          }
        }
        if (state !== "symbolic-ref" && state !== "nofollow") {
          // Ancestor links can redirect a regular named file too. Authorize its real target before FD IO.
          physical = await this.refs.physical.io(() => realpath(named));
          git.assertMetadataTargetPath(descriptor, physical);
          const actual = await inspect(physical);
          if (actual === undefined) throw new Error("原metadata实际目标缺失");
          fileFacts = actual;
          for (let parent = dirname(physical); ; parent = dirname(parent)) {
            await inspect(parent);
            if (parent === dirname(parent)) break;
          }
          const redirected = physical !== named || sourceVersion.isSymbolicLink();
          if (redirected)
            await this.refs.physical.io(() =>
              git.authorizeMetadataTarget(descriptor, physical, fileFacts),
            );
          if (fileFacts.isDirectory() && descriptor.allowDirectory) {
            state = "directory";
            signatureDirectory = true;
          } else if (descriptor.purpose === "nested-signature") state = "signature";
          else if (descriptor.purpose === "nested-marker" && fileFacts.size > 1024n * 1024n)
            state = "oversized";
          else {
            if (!fileFacts.isFile() || fileFacts.isSymbolicLink() || fileFacts.size < 0n)
              throw new Error("原metadata实际文件类型未确认");
            const boundary = async (): Promise<void> => {
              assert();
              if (redirected)
                await this.refs.physical.io(() =>
                  git.authorizeMetadataTarget(descriptor, physical, fileFacts),
                );
            };
            if (descriptor.purpose === "ignore") {
              const captured = await this.#readIgnore(physical, fileFacts, boundary);
              if ("failure" in captured) {
                readFailure = captured.failure;
                state = captured.failure.phase === "open" ? "open-failed" : "fstat-failed";
              } else {
                bytes = captured.bytes;
                digest = captured.sha256;
                state = "file";
              }
            } else {
              this.refs.reserve(Number(fileFacts.size));
              bytes = Buffer.alloc(Number(fileFacts.size));
              const captured = await this.refs.read(physical, fileFacts, bytes, boundary);
              if (captured.bytes !== bytes.length) throw new Error("原metadata完整RAM长度未确认");
              state = "file";
              digest = captured.sha256;
            }
          }
        } else if (state === "symbolic-ref") this.refs.reserve(bytes.length);
      }
    } else if (negative.some((item) => item.path === named && item.code === "ENOTDIR"))
      state = "not-directory";
    if (descriptor.purpose === "nested-signature") {
      const observed = await checkAccess();
      signatureAccess = Object.freeze({ mode: "X_OK", ...observed, directory: signatureDirectory });
    }
    if (digest === null && bytes.length > 0)
      digest = createHash("sha256").update(bytes).digest("hex");
    const version = (value: Facts): GitInputVersion => ({
      dev: String(value.dev),
      ino: String(value.ino),
      size: String(value.size),
      mtimeNs: String(value.mtimeNs),
      ctimeNs: String(value.ctimeNs),
      mode: String(value.mode),
      uid: String(value.uid),
      nlink: String(value.nlink),
    });
    assert();
    const proof: GitMetadataProof = Object.freeze({
      kind: "git-metadata-input",
      purpose: descriptor.purpose,
      path: named,
      privatePath: descriptor.privatePath,
      state,
      bytes: bytes.length,
      sha256: digest,
      ...(readFailure === undefined ? {} : { readFailure }),
      ...(signatureAccess === undefined ? {} : { access: signatureAccess }),
      ...(sourceVersion === undefined ? {} : { version: Object.freeze(version(sourceVersion)) }),
      ancestors: Object.freeze(
        [...facts]
          .filter(([path]) => path !== named)
          .map(([path, record]) =>
            Object.freeze({
              path,
              version: Object.freeze(version(record.value)),
              ...(record.target === undefined
                ? {}
                : {
                    linkSHA256: createHash("sha256").update(record.target).digest("hex"),
                  }),
            }),
          ),
      ),
      negative: Object.freeze(negative.map((item) => Object.freeze(item))),
      resourcesClosed: true,
      ramOnly: true,
    });
    this.refs.metadata(Buffer.byteLength(JSON.stringify(proof)));
    await this.refs.record(proof);
    const originalDigest = createHash("sha256").update(bytes).digest("hex");
    return Object.freeze({
      descriptor,
      proof,
      bytes,
      check: async (): Promise<void> => {
        assert();
        if (readFailure !== undefined) await this.#checkFailure(named, readFailure);
        if (signatureAccess !== undefined) {
          const observed = await checkAccess();
          if (observed.code !== signatureAccess.code || observed.errno !== signatureAccess.errno)
            throw new Error("原nested签名X_OK事实变化");
        }
        assert();
      },
      assert: (): void => {
        assert();
        if (createHash("sha256").update(bytes).digest("hex") !== originalDigest)
          throw new Error("原metadata RAM字节发生变化");
      },
    });
  }
}
