/** Copy the original checked host, fixed guest and corresponding source/license bundle. */
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inspectWindowsGitArtifact } from "../packages/core/dist/sandbox/windows-git-artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";

export async function stageWindowsGit(source, destination) {
  const original = inspectWindowsGitArtifact(source);
  let failure;
  try {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    const names = [...original.manifest.files, { path: "manifest.json", bytes: 512 * 1024 }];
    for (const entry of names) {
      original.assertCurrent();
      const path = join(original.directory, entry.path);
      if ((await realpath(path)) !== path)
        throw new Error("Windows Git package source was redirected");
      let parent = dirname(path);
      while (parent !== original.directory) {
        const info = await lstat(parent);
        if (!info.isDirectory() || info.isSymbolicLink())
          throw new Error("Windows Git package source ancestor was replaced");
        parent = dirname(parent);
      }
      const bytes = await readPackagingFile(path, entry.bytes);
      if (
        entry.sha256 &&
        (bytes.length !== entry.bytes ||
          createHash("sha256").update(bytes).digest("hex") !== entry.sha256)
      )
        throw new Error("Windows Git package source checksum changed: " + entry.path);
      original.assertCurrent();
      const target = join(destination, entry.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      if (
        createHash("sha256")
          .update(await readPackagingFile(target, bytes.length))
          .digest("hex") !== createHash("sha256").update(bytes).digest("hex")
      )
        throw new Error("Windows Git packaged copy changed: " + entry.path);
    }
    const copied = inspectWindowsGitArtifact(destination);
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
        "Windows Git packaging or original artifact close unconfirmed",
      );
    }
  }
}
