import type { HuntPredecessorData } from "./hunt-predecessor.js";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  assertPrivateRuntimePath,
  filesystemPathKey,
  PrivateRuntimeDirectoryCreation,
} from "../platform.js";
import type { GitObjectsData } from "./hunt-snapshot-objects.js";
import type { HuntInventoryData } from "./hunt-git-inventory.js";
import type { HuntGitInputData } from "./hunt-git-inputs.js";
import type { HuntCandidateData, HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type { HuntExecutionData } from "./hunt-snapshot-execution.js";
import type { HuntPublicationData } from "./hunt-publication-plan.js";
import type { HuntRetainedTreeAuditData } from "./hunt-retained-tree-audit.js";

export type HuntArtifactIdentity = {
  taskId: string;
  rootTaskId: string;
  parentTaskId: string | null;
  agentId: string;
  generation: number;
  attempt: {
    logicalTaskId: string;
    ordinal: number;
    previousTaskId: string | null;
    decisionId: string | null;
  };
  intentId: string | null;
  semanticRoot: string;
  sourceExecutionRoot: string;
  ledger: { source: string; throughSeq: number; sourceComplete: boolean };
};
export type HuntArtifactProvenance = HuntArtifactIdentity & {
  artifactId: string;
  dir: string;
  path: string;
  offset: number;
  sha256: string;
  descriptorAcquired: boolean;
  firstCloseConfirmed: boolean;
  recordComplete: boolean;
};
export type HuntArtifactData =
  | HuntRetainedTreeAuditData
  | HuntPredecessorData
  | HuntPublicationData
  | HuntCandidateData
  | HuntExecutionData
  | GitObjectsData
  | HuntInventoryData
  | HuntGitInputData
  | {
      kind: "change-review";
      version: 1;
      source: "host-change-review";
      entryId: string;
      artifactId: string;
      candidateSHA256: string;
      path: string;
      basis: "ours-to-candidate";
      complete: true;
    }
  | {
      kind: "change-review-unavailable";
      version: 1;
      source: "host-change-review";
      artifactId: string;
      candidateSHA256: string;
      status: HuntMergeCandidate["status"];
      reason: string;
    }
  | {
      kind: "snapshot-policy";
      sourceRoot: string;
      payloadRoot: string;
      limits: {
        fileBytes: number;
        sourceBytes: number;
        entries: number;
        pathBytes: number;
        metadataBytes: number;
      };
      exclusions: readonly { path: string; reason: string }[];
    }
  | {
      kind: "snapshot-entry";
      path: string;
      pathBytes: string;
      type: "file" | "directory" | "symlink";
      mode: string;
      version: {
        dev: string;
        ino: string;
        size: string;
        mtimeNs: string;
        ctimeNs: string;
      };
      payload?: { path: string; bytes: number; sha256: string };
      targetBytes?: string;
      resourcesClosed: true;
    }
  | { kind: "snapshot-excluded"; path: string; reason: string }
  | {
      kind: "snapshot-complete";
      entries: number;
      bytes: number;
      metadataBytes: number;
      sha256: string;
      directoryVersionsConfirmed: true;
      baselineComplete: true;
      isolated: false;
    }
  | {
      kind: "preparation-blocked";
      reason:
        | "git-inventory-required"
        | "git-baseline-required"
        | "git-private-read-view-required"
        | "isolation-required";
      baselineComplete: boolean;
      isolated: false;
    };

/** Retain every original descriptor and promise; this owner never removes an artifact. */
export class HuntArtifact {
  readonly artifactId = randomUUID();
  readonly dir: string;
  readonly path: string;
  readonly #root: string;
  readonly #directories = new Map<string, BigIntStats>();
  readonly #hash = createHash("sha256");
  readonly identity: Readonly<HuntArtifactIdentity>;
  #file: FileHandle | undefined;
  #facts: BigIntStats | undefined;
  #open: Promise<FileHandle> | undefined;
  #pending: Promise<void> | undefined;
  #io: Promise<unknown> | undefined;
  #failedIO: Promise<unknown> | undefined;
  #closing: Promise<void> | undefined;
  #firstClose: Promise<void> | undefined;
  #closeAttempted = false;
  #closeFailure: unknown;
  #interrupted = false;
  #closed = false;
  #failure: unknown;
  #admissionFailure: unknown;
  #recordComplete = false;
  #offset = 0;
  #sequence = 0;
  #reserved = false;
  #directoryCreation: PrivateRuntimeDirectoryCreation | undefined;

  constructor(dataDirectory: string, identity: HuntArtifactIdentity) {
    if (
      !identity.taskId ||
      /[\\/:*?"<>|\x00-\x1f]/u.test(identity.taskId) ||
      identity.taskId === "." ||
      identity.taskId === ".." ||
      !Number.isSafeInteger(identity.generation) ||
      identity.generation < 1 ||
      [identity.semanticRoot, identity.sourceExecutionRoot].some(
        (root) => !isAbsolute(root) || root.includes("\0") || Buffer.byteLength(root) > 4096,
      )
    )
      throw new Error("工件原身份或根路径无效");
    this.identity = Object.freeze({
      ...identity,
      attempt: Object.freeze({ ...identity.attempt }),
      ledger: Object.freeze({ ...identity.ledger }),
    });
    this.#root = resolve(dataDirectory);
    this.dir = join(
      this.#root,
      "artifacts",
      `${identity.taskId}.g${identity.generation}.${this.artifactId}`,
    );
    this.path = join(this.dir, "manifest.jsonl");
  }

  get provenance(): HuntArtifactProvenance {
    return {
      ...this.identity,
      artifactId: this.artifactId,
      dir: this.dir,
      path: this.path,
      offset: this.#offset,
      sha256: this.#hash.copy().digest("hex"),
      descriptorAcquired: this.#file !== undefined,
      firstCloseConfirmed: this.#firstClose !== undefined && this.#closed,
      recordComplete: this.#recordComplete,
    };
  }

  #own(operation: () => Promise<void>): Promise<void> {
    if (
      this.#pending !== undefined ||
      this.#closing !== undefined ||
      this.#failure !== undefined ||
      this.#admissionFailure !== undefined
    )
      throw new Error("原工件操作尚未确认或已封口，不能重派");
    const original = (this.#pending = Promise.resolve().then(operation));
    void original.then(
      () => {
        if (this.#pending === original) this.#pending = undefined;
      },
      (error: unknown) => {
        if (error !== this.#admissionFailure) this.#failure ??= error;
        this.#pending = undefined;
      },
    );
    return original;
  }

  #guard(assertCurrent: () => void): void {
    if (this.#interrupted) throw this.#admissionFailure;
    try {
      assertCurrent();
    } catch (error) {
      this.#admissionFailure = error;
      this.#interrupted = true;
      this.#requestClose();
      throw error;
    }
  }

  #dispatch<T>(assertCurrent: () => void, operation: () => Promise<T>): Promise<T> {
    this.#guard(assertCurrent);
    return this.#observe(operation());
  }

  #requestClose(): void {
    const file = this.#file;
    if (file === undefined || this.#closeAttempted) return;
    this.#closeAttempted = true;
    try {
      this.#firstClose = file.close();
      void this.#firstClose.then(
        () => {
          this.#closed = true;
        },
        (error: unknown) => {
          this.#closeFailure = error;
        },
      );
    } catch (error) {
      this.#closeFailure = error;
    }
  }

  async #observe<T>(original: Promise<T>): Promise<T> {
    this.#io = original;
    try {
      return await original;
    } catch (error) {
      this.#failedIO ??= original;
      throw error;
    } finally {
      this.#io = undefined;
    }
  }

  async #directory(path: string, exclusive: boolean, assertCurrent: () => void): Promise<void> {
    let created: Readonly<{ dev: string; ino: string }> | undefined;
    if (exclusive) {
      await this.#checkDirectories(assertCurrent);
      this.#guard(assertCurrent);
      const creation = new PrivateRuntimeDirectoryCreation(path, () => this.#guard(assertCurrent));
      this.#directoryCreation = creation;
      created = await this.#dispatch(assertCurrent, () => creation.ready);
    } else {
      try {
        await this.#dispatch(assertCurrent, () => lstat(path, { bigint: true }));
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        const parent = dirname(path);
        if (parent === path) throw error;
        await this.#directory(parent, false, assertCurrent);
        await this.#checkDirectories(assertCurrent);
        this.#guard(assertCurrent);
        try {
          await this.#dispatch(assertCurrent, () => mkdir(path, { mode: 0o700 }));
        } catch (created) {
          if (!(created instanceof Error) || !("code" in created) || created.code !== "EEXIST")
            throw created;
        }
      }
    }
    const facts = await this.#dispatch(assertCurrent, () => lstat(path, { bigint: true }));
    if (
      !facts.isDirectory() ||
      facts.isSymbolicLink() ||
      (created !== undefined &&
        (facts.dev.toString() !== created.dev || facts.ino.toString() !== created.ino)) ||
      filesystemPathKey(await this.#dispatch(assertCurrent, () => realpath(path))) !==
        filesystemPathKey(path)
    )
      throw new Error("工件目录边界或真实实体未确认");
    if (
      path === this.#root ||
      path.startsWith(this.#root + "/") ||
      path.startsWith(this.#root + "\\")
    )
      await this.#dispatch(assertCurrent, () => assertPrivateRuntimePath(path, facts));
    const previous = this.#directories.get(path);
    if (previous !== undefined && (previous.dev !== facts.dev || previous.ino !== facts.ino))
      throw new Error("原工件目录实体被替换");
    this.#directories.set(path, facts);
  }

  async #checkDirectories(assertCurrent: () => void): Promise<void> {
    for (const [path, original] of this.#directories) {
      const current = await this.#dispatch(assertCurrent, () => lstat(path, { bigint: true }));
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        original.dev !== current.dev ||
        original.ino !== current.ino ||
        original.mode !== current.mode ||
        original.uid !== current.uid ||
        filesystemPathKey(await this.#dispatch(assertCurrent, () => realpath(path))) !==
          filesystemPathKey(path)
      )
        throw new Error("原工件目录边界或身份已变化");
    }
  }

  async #checkFile(assertCurrent: () => void): Promise<FileHandle> {
    await this.#checkDirectories(assertCurrent);
    const file = this.#file,
      original = this.#facts;
    if (file === undefined || original === undefined) throw new Error("原manifest FD未取得");
    const descriptor = await this.#dispatch(assertCurrent, () => file.stat({ bigint: true }));
    const named = await this.#dispatch(assertCurrent, () => lstat(this.path, { bigint: true }));
    if (
      !named.isFile() ||
      named.isSymbolicLink() ||
      descriptor.size !== BigInt(this.#offset) ||
      original.dev !== descriptor.dev ||
      original.ino !== descriptor.ino ||
      original.dev !== named.dev ||
      original.ino !== named.ino ||
      named.nlink !== 1n
    )
      throw new Error("原manifest实体、长度或FD身份已变化");
    await this.#dispatch(assertCurrent, () =>
      assertPrivateRuntimePath(this.path, descriptor, file.fd),
    );
    return file;
  }

  reserve(assertCurrent: () => void): Promise<void> {
    if (this.#reserved) throw new Error("原工件不得再次创建");
    this.#reserved = true;
    return this.#own(async () => {
      for (const path of [this.#root, join(this.#root, "artifacts"), this.dir]) {
        this.#guard(assertCurrent);
        await this.#directory(path, path === this.dir, assertCurrent);
        this.#guard(assertCurrent);
      }
      await this.#checkDirectories(assertCurrent);
      this.#guard(assertCurrent);
      this.#open = open(this.path, "wx+", 0o600);
      void this.#open.then(
        (file) => {
          this.#file = file;
          if (this.#interrupted) this.#requestClose();
        },
        () => {},
      );
      const file = (this.#file = await this.#observe(this.#open));
      this.#facts = await this.#dispatch(assertCurrent, () => file.stat({ bigint: true }));
      await this.#write(
        {
          version: 1,
          source: "hunt-artifact",
          kind: "header",
          ...this.identity,
          artifactId: this.artifactId,
          dir: this.dir,
          path: this.path,
          phase: "preparing",
          baselineComplete: false,
          isolated: false,
        },
        assertCurrent,
      );
      await this.#dispatch(assertCurrent, () => file.sync());
      await this.#checkFile(assertCurrent);
    });
  }

  append(phase: string, assertCurrent: () => void, data?: HuntArtifactData): Promise<void> {
    return this.#own(() =>
      this.#write(
        {
          version: 1,
          source: "hunt-artifact",
          kind: "event",
          artifactId: this.artifactId,
          sequence: ++this.#sequence,
          phase,
          ...(data === undefined ? {} : { data }),
        },
        assertCurrent,
      ),
    );
  }

  async #write(record: object, assertCurrent: () => void): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(record) + "\n");
    if (bytes.length > 64 * 1024) throw new Error("manifest单条元数据超过64KiB，未截断");
    let offset = 0;
    while (offset < bytes.length) {
      const file = await this.#checkFile(assertCurrent);
      this.#guard(assertCurrent);
      this.#recordComplete = false;
      const { bytesWritten } = await this.#dispatch(assertCurrent, () =>
        file.write(bytes, offset, bytes.length - offset, this.#offset),
      );
      if (
        !Number.isSafeInteger(bytesWritten) ||
        bytesWritten < 1 ||
        bytesWritten > bytes.length - offset
      )
        throw new Error("原manifest短写长度无效，未猜测保存成功");
      this.#hash.update(bytes.subarray(offset, offset + bytesWritten));
      this.#offset += bytesWritten;
      offset += bytesWritten;
    }
    this.#recordComplete = true;
    this.#guard(assertCurrent);
  }

  close(mode: "normal" | "interrupted" = "normal", cause?: unknown): Promise<void> {
    if (mode === "interrupted") {
      this.#interrupted = true;
      this.#admissionFailure ??= cause === undefined ? new Error("原manifest准入已撤销") : cause;
      this.#requestClose();
    }
    if (this.#closing === undefined)
      this.#closing = Promise.resolve().then(async () => {
        if (this.#pending !== undefined) {
          try {
            await this.#pending;
          } catch (error) {
            if (error !== this.#admissionFailure) this.#failure ??= error;
          }
        }
        await this.#directoryCreation?.drain();
        const file = this.#file;
        if (file !== undefined) {
          try {
            if (!this.#interrupted && this.#failure === undefined) {
              if (this.#recordComplete)
                await this.#write(
                  {
                    version: 1,
                    source: "hunt-artifact",
                    kind: "event",
                    artifactId: this.artifactId,
                    sequence: ++this.#sequence,
                    phase: "close-requested",
                  },
                  () => {},
                );
              await this.#dispatch(
                () => {},
                () => file.sync(),
              );
              await this.#checkFile(() => {});
              const hash = createHash("sha256"),
                buffer = Buffer.alloc(64 * 1024);
              let offset = 0;
              while (offset < this.#offset) {
                const size = Math.min(buffer.length, this.#offset - offset);
                const { bytesRead } = await this.#dispatch(
                  () => {},
                  () => file.read(buffer, 0, size, offset),
                );
                if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
                  throw new Error("原manifest完整字节读取未确认");
                hash.update(buffer.subarray(0, bytesRead));
                offset += bytesRead;
              }
              await this.#checkFile(() => {});
              if (hash.digest("hex") !== this.provenance.sha256)
                throw new Error("原manifest内容版本已变化");
            }
          } catch (error) {
            if (error !== this.#admissionFailure) this.#failure ??= error;
          }
          this.#requestClose();
          try {
            if (this.#firstClose === undefined)
              throw new Error("原首次FD关闭派发未确认，不能重调close", {
                cause: this.#closeFailure,
              });
            await this.#firstClose;
          } catch (error) {
            this.#closeFailure ??= error;
          }
        } else this.#closed = true;
        if (this.#closeFailure !== undefined)
          throw this.#failure === undefined
            ? this.#closeFailure
            : new AggregateError(
                [this.#failure, this.#closeFailure],
                "manifest操作与首次FD关闭均未确认",
              );
        if (this.#failure !== undefined && !this.#closedInstallationRejection())
          throw this.#failure;
      });
    return this.#closing;
  }

  #closedInstallationRejection(): boolean {
    return (
      this.#open === undefined &&
      this.#file === undefined &&
      this.#pending === undefined &&
      this.#io === undefined &&
      this.#closeFailure === undefined &&
      (this.#directoryCreation?.hasClosedInstallationRejection(this.#failure) ?? false)
    );
  }

  assertSettled(): void {
    this.#directoryCreation?.assertSettled();
    if (
      !this.#closed ||
      this.#pending !== undefined ||
      this.#io !== undefined ||
      this.#closeFailure !== undefined ||
      (this.#failure !== undefined && !this.#closedInstallationRejection())
    )
      throw new Error("原manifest操作/首次关闭未确认，保留原FD与工件", {
        cause:
          this.#failure ?? this.#closeFailure ?? this.#firstClose ?? this.#io ?? this.#failedIO,
      });
  }
}
