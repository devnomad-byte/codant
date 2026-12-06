import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";

import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import { sameOwnedFileMetadata, type OwnedFileFacts } from "./file-version.js";
import type { HuntExecutionFilesystem } from "./hunt-execution-filesystem.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { GitObjectStoreCapture } from "./hunt-snapshot-objects.js";

type CopyRefs = {
  filesystem: HuntExecutionFilesystem;
  physical: HuntSnapshotIO;
  payloadFacts: (path: string) => OwnedFileFacts | undefined;
  guard: () => void;
};

/** Copy the issued compressed graph; writing Git may freshen even alternate objects. */
export async function copyExecutionObjectStore(
  refs: CopyRefs,
  store: GitObjectStoreCapture,
  commonDir: string,
): Promise<void> {
  refs.guard();
  refs.filesystem.assertRoot(commonDir);
  await store.check();
  const roots = new Map<string, string>();
  for (const root of store.roots) {
    store.assertCurrent();
    if (roots.has(root.privatePath)) throw new Error("执行对象图重复原根");
    let target: string;
    if (root.privatePath === "common/objects") target = join(commonDir, "objects");
    else if (/^object-alternates\/[1-9][0-9]*$/u.test(root.privatePath))
      target = join(commonDir, "codant-object-alternates", root.privatePath.split("/")[1] ?? "");
    else throw new Error("执行对象图并非原捕获固定根");
    roots.set(root.privatePath, await refs.filesystem.directory(target));
  }
  if (!roots.has("common/objects")) throw new Error("执行对象图缺原主库");
  const destination = (path: string): string => {
    if (isAbsolute(path) || path.includes("\0")) throw new Error("执行对象路径越界");
    for (const [source, target] of roots) {
      if (!path.startsWith(source + "/")) continue;
      const parts = path.slice(source.length + 1).split("/");
      if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes(sep)))
        throw new Error("执行对象路径穿越原根");
      return join(target, ...parts);
    }
    throw new Error("执行对象文件缺原图根");
  };
  let total = 0;
  const reserve = (bytes: number): void => {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || total + bytes > 2 * 1024 ** 3)
      throw new RangeError("执行对象完整副本超过2GiB预算");
    total += bytes;
  };
  const guard = (): void => {
    refs.guard();
    store.assertCurrent();
  };
  for (const captured of store.files) {
    guard();
    if (captured.context !== store.context) throw new Error("执行对象文件不是同原捕获context");
    captured.assertCurrent();
    const payload = captured.payload;
    reserve(payload.bytes);
    const expected = refs.payloadFacts(payload.path);
    if (expected === undefined || expected.size !== BigInt(payload.bytes))
      throw new Error("执行对象缺同Snapshot原payload版本");
    await refs.filesystem.writeObject(
      destination(captured.privatePath),
      async (accept) => {
        const held = await refs.physical.acquire(() => open(payload.path, "r"), {
          path: payload.path,
          phase: "open",
        });
        const file = held.handle as FileHandle;
        let failure: unknown;
        try {
          const boundary = async (): Promise<void> => {
            guard();
            captured.assertCurrent();
            const current = await refs.physical.io(() => file.stat({ bigint: true }));
            const named = await refs.physical.io(() => lstat(payload.path, { bigint: true }));
            if (
              !current.isFile() ||
              named.isSymbolicLink() ||
              current.nlink !== 1n ||
              !sameOwnedFileMetadata(expected, current) ||
              !sameOwnedFileMetadata(expected, named) ||
              filesystemPathKey(await refs.physical.io(() => realpath(payload.path))) !==
                filesystemPathKey(payload.path)
            )
              throw new Error("执行对象原payload实体或版本变化");
            await refs.physical.io(() => assertPrivateRuntimePath(payload.path, current, file.fd));
          };
          await boundary();
          const hash = createHash("sha256"),
            buffer = Buffer.alloc(64 * 1024);
          let offset = 0;
          while (offset < payload.bytes) {
            await boundary();
            const length = Math.min(buffer.length, payload.bytes - offset);
            const { bytesRead } = await refs.physical.io(() =>
              file.read(buffer, 0, length, offset),
            );
            if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > length)
              throw new Error("执行对象原payload完整短读未确认");
            const bytes = Buffer.from(buffer.subarray(0, bytesRead));
            hash.update(bytes);
            await accept(bytes);
            offset += bytesRead;
          }
          await boundary();
          if (hash.digest("hex") !== payload.sha256)
            throw new Error("执行对象原payload完整hash变化");
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          try {
            await refs.physical.close(held);
          } catch (error) {
            throw new AggregateError(
              [...(failure === undefined ? [] : [failure]), error],
              "执行对象复制及原payload首次关闭未确认",
            );
          }
        }
      },
      payload,
    );
  }
  const writeBytes = async (path: string, bytes: Buffer): Promise<void> => {
    reserve(bytes.length);
    await refs.filesystem.writeObject(
      path,
      async (accept) => {
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
          guard();
          await accept(Buffer.from(bytes.subarray(offset, offset + 64 * 1024)));
        }
      },
      { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    );
  };
  for (const root of store.roots) {
    guard();
    if (!root.alternatesPresent) continue;
    const paths = root.alternates.map((source) => {
      const target = roots.get(source);
      if (target === undefined) throw new Error("执行alternate边缺原图根");
      if (/[\0\r\n]/u.test(target)) throw new Error("执行alternate路径不能无损表达");
      return target.split(sep).join("/");
    });
    await writeBytes(
      destination(root.privatePath + "/info/alternates"),
      Buffer.from(paths.join("\n") + (paths.length === 0 ? "" : "\n")),
    );
  }
  const compat = store.compatObjectMap;
  if (compat !== null) {
    compat.assert();
    if (compat.proof.state === "file")
      await writeBytes(destination("common/objects/loose-object-idx"), compat.bytes);
    else if (compat.proof.state !== "absent") throw new Error("执行兼容对象映射原状态未确认");
    compat.assert();
  }
  await store.check();
  guard();
}
