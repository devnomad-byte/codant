import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  inspectMacosGitArtifact,
  MACOS_GIT_NAME,
  MACOS_GIT_SIDECARS,
} from "../packages/core/dist/sandbox/macos-git-artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";

/** Node and Bun receive the same checked sidecar. No helper is executed. */
export async function stageMacosGit(source, destination) {
  const original = inspectMacosGitArtifact(source);
  let failure;
  try {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const name of MACOS_GIT_SIDECARS) {
      original.assertCurrent();
      const bytes = await readPackagingFile(join(source, name), 32 * 1024 * 1024);
      original.assertCurrent();
      await writeFile(join(destination, name), bytes, {
        flag: "wx",
        mode: name === MACOS_GIT_NAME ? 0o700 : 0o600,
      });
    }
    const copied = inspectMacosGitArtifact(destination);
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
        "macOS Git sidecar close unconfirmed",
      );
    }
  }
}
