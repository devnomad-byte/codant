import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";

import { assertPrivateRuntimePath } from "../platform.js";
import type { CapturedGitMetadata } from "./hunt-git-context.js";
import type { GitObjectFileCapture, GitObjectStoreCapture } from "./hunt-snapshot-objects.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";

type Facts = Readonly<
  Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink">
>;
export type PrivateFileFact = { facts: Facts; sha256: string; bytes: number };
type ObjectPrivateRefs = {
  physical: HuntSnapshotIO;
  dir: () => string;
  guard: () => void;
  payloads: Map<string, Facts>;
  files: Map<string, PrivateFileFact>;
  facts: (facts: BigIntStats) => Facts;
  same: (a: Facts, b: Facts) => boolean;
  directory: (path: string, deadline: number) => Promise<void>;
  write: (path: string, bytes: Buffer, deadline: number) => Promise<void>;
  assertFile: (file: GitObjectFileCapture, currentOnly: boolean) => void;
  assertStore: (store: GitObjectStoreCapture, currentOnly: boolean) => void;
  assertCaptured: (captured: CapturedGitMetadata) => void;
  isMapped: (captured: CapturedGitMetadata) => boolean;
  beginRetain: () => void;
  holdRetain: (promise: Promise<unknown>) => void;
};

/** Object streams and split-index refresh borrow the original private files and Snapshot FD owner. */
export class HuntSnapshotPrivateObjects {
  readonly #mapped = new Map<GitObjectFileCapture, Promise<void>>();
  readonly #stores = new Map<GitObjectStoreCapture, Promise<void>>();
  constructor(private readonly refs: ObjectPrivateRefs) {}

  #guard(deadline: number): void {
    this.refs.guard();
    if (Date.now() >= deadline) throw new Error("原私有object映射30秒预算耗尽");
  }
  #path(relative: string): string {
    if (
      relative === "" ||
      isAbsolute(relative) ||
      relative.includes("\0") ||
      relative
        .split("/")
        .some((part) => part === "" || part === "." || part === ".." || part.includes(sep))
    )
      throw new Error("原已签object私有固定路径越界");
    return join(this.refs.dir(), "git-read-view", ...relative.split("/"));
  }
  #retain(operation: () => Promise<void>): Promise<void> {
    this.refs.guard();
    this.refs.beginRetain();
    const original = Promise.resolve().then(operation);
    this.refs.holdRetain(original);
    return original;
  }
  mapObject(captured: GitObjectFileCapture): Promise<void> {
    this.refs.assertFile(captured, true);
    const cached = this.#mapped.get(captured);
    if (cached !== undefined) return cached;
    const original = this.#retain(async () => {
      const deadline = Date.now() + 30_000,
        path = this.#path(captured.privatePath);
      const expected = this.refs.payloads.get(captured.payload.path);
      if (expected === undefined || expected.size !== BigInt(captured.payload.bytes))
        throw new Error("原object缺同Snapshot实际payload版本");
      await this.refs.directory(dirname(path), deadline);
      const inputHeld = await this.refs.physical.acquire(() => open(captured.payload.path, "r"), {
        path: captured.payload.path,
        phase: "open",
      });
      let failure: unknown;
      try {
        const input = inputHeld.handle as FileHandle;
        const inputFacts = await this.refs.physical.io(() => input.stat({ bigint: true }));
        const inputNamed = await this.refs.physical.io(() =>
          lstat(captured.payload.path, { bigint: true }),
        );
        if (
          !inputFacts.isFile() ||
          inputNamed.isSymbolicLink() ||
          !this.refs.same(expected, inputFacts) ||
          !this.refs.same(expected, inputNamed)
        )
          throw new Error("原object payload FD/path不是同已闭合实体");
        await this.refs.physical.io(() =>
          assertPrivateRuntimePath(captured.payload.path, inputFacts, input.fd),
        );
        const outputHeld = await this.refs.physical.acquire(() => open(path, "wx+", 0o600), {
          path,
          phase: "open",
        });
        let outputFailure: unknown;
        try {
          const output = outputHeld.handle as FileHandle;
          const initial = await this.refs.physical.io(() => output.stat({ bigint: true }));
          if (!initial.isFile() || initial.size !== 0n || initial.nlink !== 1n)
            throw new Error("原private object排他FD实体未确认");
          await this.refs.physical.io(() => assertPrivateRuntimePath(path, initial, output.fd));
          const buffer = Buffer.alloc(64 * 1024),
            hash = createHash("sha256");
          let offset = 0;
          while (offset < captured.payload.bytes) {
            this.#guard(deadline);
            this.refs.assertFile(captured, true);
            const current = await this.refs.physical.io(() => input.stat({ bigint: true }));
            const named = await this.refs.physical.io(() =>
              lstat(captured.payload.path, { bigint: true }),
            );
            if (
              named.isSymbolicLink() ||
              !this.refs.same(expected, current) ||
              !this.refs.same(expected, named)
            )
              throw new Error("原object payload流中版本变化");
            const size = Math.min(buffer.length, captured.payload.bytes - offset);
            const { bytesRead } = await this.refs.physical.io(() =>
              input.read(buffer, 0, size, offset),
            );
            if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > size)
              throw new Error("原object payload完整流读取未确认");
            hash.update(buffer.subarray(0, bytesRead));
            let written = 0;
            while (written < bytesRead) {
              this.#guard(deadline);
              const result = await this.refs.physical.io(() =>
                output.write(buffer, written, bytesRead - written, offset + written),
              );
              if (
                !Number.isSafeInteger(result.bytesWritten) ||
                result.bytesWritten < 1 ||
                result.bytesWritten > bytesRead - written
              )
                throw new Error("原private object短写未确认");
              written += result.bytesWritten;
            }
            offset += bytesRead;
          }
          const sourceEnd = await this.refs.physical.io(() => input.stat({ bigint: true }));
          const sourceName = await this.refs.physical.io(() =>
            lstat(captured.payload.path, { bigint: true }),
          );
          if (
            !this.refs.same(expected, sourceEnd) ||
            !this.refs.same(expected, sourceName) ||
            sourceName.isSymbolicLink() ||
            hash.digest("hex") !== captured.payload.sha256
          )
            throw new Error("原object完整payload内容或版本变化");
          await this.refs.physical.io(() => output.sync());
          const reread = createHash("sha256");
          offset = 0;
          while (offset < captured.payload.bytes) {
            this.#guard(deadline);
            this.refs.assertFile(captured, true);
            const size = Math.min(buffer.length, captured.payload.bytes - offset);
            const result = await this.refs.physical.io(() => output.read(buffer, 0, size, offset));
            if (
              !Number.isSafeInteger(result.bytesRead) ||
              result.bytesRead < 1 ||
              result.bytesRead > size
            )
              throw new Error("原private object完整回读未确认");
            reread.update(buffer.subarray(0, result.bytesRead));
            offset += result.bytesRead;
          }
          const actual = await this.refs.physical.io(() => output.stat({ bigint: true }));
          const named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
          if (
            actual.dev !== initial.dev ||
            actual.ino !== initial.ino ||
            actual.mode !== initial.mode ||
            actual.uid !== initial.uid ||
            actual.nlink !== 1n ||
            actual.size !== BigInt(captured.payload.bytes) ||
            named.isSymbolicLink() ||
            !this.refs.same(actual, named) ||
            reread.digest("hex") !== captured.payload.sha256
          )
            throw new Error("原private object FD/path/内容未确认");
          await this.refs.physical.io(() => assertPrivateRuntimePath(path, actual, output.fd));
          const facts = this.refs.facts(actual);
          this.refs.payloads.set(path, facts);
          this.refs.files.set(path, {
            facts,
            bytes: captured.payload.bytes,
            sha256: captured.payload.sha256,
          });
        } catch (error) {
          outputFailure = error;
          throw error;
        } finally {
          try {
            await this.refs.physical.close(outputHeld);
          } catch (error) {
            throw new AggregateError(
              [...(outputFailure === undefined ? [] : [outputFailure]), error],
              "原private object首次关闭未确认",
            );
          }
        }
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(inputHeld);
        } catch (error) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), error],
            "原object payload首次关闭未确认",
          );
        }
      }
      this.refs.assertFile(captured, true);
    });
    this.#mapped.set(captured, original);
    return original;
  }

  mapObjectStore(store: GitObjectStoreCapture): Promise<void> {
    this.refs.assertStore(store, true);
    const cached = this.#stores.get(store);
    if (cached !== undefined) return cached;
    const original = this.#retain(async () => {
      const deadline = Date.now() + 30_000;
      for (const root of store.roots) {
        this.#guard(deadline);
        await this.refs.directory(this.#path(root.privatePath), deadline);
      }
      for (const file of store.files) {
        this.#guard(deadline);
        await this.mapObject(file);
      }
      for (const root of store.roots) {
        this.#guard(deadline);
        this.refs.assertStore(store, true);
        if (!root.alternatesPresent) continue;
        const paths = root.alternates.map((relative) => this.#path(relative));
        // Every target was already captured as an authorized root; source raw alternates never reach disk.
        const bytes = Buffer.from(
          paths.map((path) => path.split(sep).join("/")).join("\n") +
            (paths.length === 0 ? "" : "\n"),
        );
        if (bytes.includes(0) || paths.some((path) => path.includes("\n") || path.includes("\r")))
          throw new Error("原private alternate派生路径含不可无损行分隔");
        await this.refs.write(
          join(this.#path(root.privatePath), "info", "alternates"),
          bytes,
          deadline,
        );
      }
      this.refs.assertStore(store, true);
    });
    this.#stores.set(store, original);
    return original;
  }

  refreshSharedIndex(captured: CapturedGitMetadata): Promise<void> {
    this.refs.assertCaptured(captured);
    if (
      captured.descriptor.purpose !== "shared-index" ||
      captured.proof.state !== "file" ||
      !this.refs.isMapped(captured)
    )
      throw new Error("private shared refresh缺同Snapshot原shared映射能力");
    return this.#retain(async () => {
      const path = this.#path(captured.descriptor.privatePath),
        expected = this.refs.files.get(path);
      if (expected === undefined || expected.sha256 !== captured.proof.sha256)
        throw new Error("private shared refresh缺原私有完整内容");
      const deadline = Date.now() + 30_000,
        held = await this.refs.physical.acquire(() => open(path, "r"), { path, phase: "open" });
      let failure: unknown;
      try {
        const file = held.handle as FileHandle;
        const before = await this.refs.physical.io(() => file.stat({ bigint: true }));
        const fixed = ["dev", "ino", "size", "mode", "uid", "nlink"] as const;
        if (!before.isFile() || fixed.some((field) => before[field] !== expected.facts[field]))
          throw new Error("private shared refresh改动内容实体/权限");
        await this.refs.physical.io(() => assertPrivateRuntimePath(path, before, file.fd));
        const buffer = Buffer.alloc(64 * 1024),
          hash = createHash("sha256");
        let offset = 0;
        while (offset < expected.bytes) {
          this.#guard(deadline);
          this.refs.assertCaptured(captured);
          const result = await this.refs.physical.io(() =>
            file.read(buffer, 0, Math.min(buffer.length, expected.bytes - offset), offset),
          );
          if (
            !Number.isSafeInteger(result.bytesRead) ||
            result.bytesRead < 1 ||
            result.bytesRead > Math.min(buffer.length, expected.bytes - offset)
          )
            throw new Error("private shared refresh完整FD回读未确认");
          hash.update(buffer.subarray(0, result.bytesRead));
          offset += result.bytesRead;
        }
        const after = await this.refs.physical.io(() => file.stat({ bigint: true })),
          named = await this.refs.physical.io(() => lstat(path, { bigint: true }));
        if (
          named.isSymbolicLink() ||
          !this.refs.same(before, after) ||
          !this.refs.same(after, named) ||
          hash.digest("hex") !== expected.sha256
        )
          throw new Error("private shared refresh内容/版本未确认");
        const facts = this.refs.facts(after);
        expected.facts = facts;
        this.refs.payloads.set(path, facts);
        this.refs.assertCaptured(captured);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await this.refs.physical.close(held);
        } catch (error) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), error],
            "private shared refresh首次关闭未确认",
          );
        }
      }
    });
  }
}
