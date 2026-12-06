import { chmod, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { inspectClipboardArtifact } from "../packages/core/dist/clipboard-artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";

/** Package the exact same inspected clipboard helper for Node and Bun. Never execute it. */
export async function stageClipboard(source, destination) {
  const original = inspectClipboardArtifact(source);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const name of [
    basename(original.binary),
    "manifest.json",
    "LICENSE",
    "NOTICE",
    "dependency-licenses.json",
    "THIRD_PARTY_LICENSES.txt",
  ]) {
    const bytes = await readPackagingFile(join(source, name), 32 * 1024 * 1024);
    const executable = name === original.manifest.name;
    await writeFile(join(destination, name), bytes, {
      flag: "wx",
      mode: executable ? 0o700 : 0o600,
    });
    if (executable && process.platform !== "win32") await chmod(join(destination, name), 0o700);
  }
  inspectClipboardArtifact(destination);
}
