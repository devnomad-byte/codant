/** Make the pinned Linux sidecar available to source builds as well as bundles. */
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "linux") {
  const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  const native = join(root, "packages/core/dist/native");
  await mkdir(native, { recursive: true, mode: 0o700 });
  const stat = await lstat(native);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(native)) !== native)
    throw new Error("Linux native output directory is not canonical");
  const { stageLinuxBwrap } = await import("./package-native-dependencies.mjs");
  await stageLinuxBwrap(root, native, process.arch);
}
