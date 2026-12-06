import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  inspectMacosTreeArtifact,
  MACOS_TREE_BINARY,
  MACOS_TREE_DIRECTORIES,
  MACOS_TREE_SIDECARS,
} from "../packages/core/dist/sandbox/macos-tree-artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";

/** Same signed sidecar for Node and Bun. Never executes or re-signs the helper. */
export async function stageMacosTree(source, destination) {
  const original = inspectMacosTreeArtifact(source);
  let failure;
  try {
    await mkdir(destination, { mode: 0o700 });
    const info = await lstat(destination);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await realpath(destination)) !== resolve(destination)
    )
      throw new Error("macOS tree packaging destination is not original");
    for (const name of MACOS_TREE_DIRECTORIES)
      await mkdir(join(destination, name), { mode: 0o700 });
    for (const name of MACOS_TREE_SIDECARS) {
      original.assertCurrent();
      const bytes = await readPackagingFile(
        join(source, name),
        name === MACOS_TREE_BINARY ? 32 * 1024 * 1024 : 256 * 1024,
      );
      original.assertCurrent();
      await writeFile(join(destination, name), bytes, {
        flag: "wx",
        mode: name === MACOS_TREE_BINARY ? 0o700 : 0o600,
      });
    }
    const copied = inspectMacosTreeArtifact(destination);
    copied.close();
    original.assertCurrent();
  } catch (cause) {
    failure = cause;
    throw cause;
  } finally {
    try {
      original.close();
    } catch (cause) {
      throw new AggregateError(
        failure === undefined ? [cause] : [failure, cause],
        "macOS tree sidecar close unconfirmed",
      );
    }
  }
}
