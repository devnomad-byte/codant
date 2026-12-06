import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { inspectDesktopArtifact } from "../packages/core/dist/desktop/artifact.js";
import { readPackagingFile } from "./package-native-dependencies.mjs";

/** Package the exact same inspected desktop helper for Node and Bun. Never execute it. */
export async function stageDesktop(source, destination) {
  const original = inspectDesktopArtifact(source);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const name of [
    basename(original.binary),
    "manifest.json",
    "LICENSE",
    "NOTICE",
    "dependency-licenses.json",
    "THIRD_PARTY_LICENSES.txt",
    "source-files.json",
  ]) {
    const bytes = await readPackagingFile(join(source, name), 32 * 1024 * 1024);
    const executable = name === original.manifest.name;
    await writeFile(join(destination, name), bytes, {
      flag: "wx",
      mode: executable ? 0o700 : 0o600,
    });
    if (executable && process.platform !== "win32") await chmod(join(destination, name), 0o700);
  }
  const staged = inspectDesktopArtifact(destination);
  if (JSON.stringify(staged.manifest) !== JSON.stringify(original.manifest))
    throw new Error("Desktop manifest changed during packaging");
  const sources = JSON.parse(
    (await readPackagingFile(join(destination, "source-files.json"), 1024 * 1024)).toString("utf8"),
  );
  if (
    createHash("sha256").update(JSON.stringify(sources)).digest("hex") !==
    original.manifest.sourceSha256
  )
    throw new Error("Desktop source inventory differs from the inspected build manifest");
}
