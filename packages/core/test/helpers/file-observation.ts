import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileVersion, readFileSnapshot } from "../../src/ant/file-version.js";
import type { ReadFileState } from "../../src/ant/scout.js";

/** Only small, newly seeded files in the existing real-FS fixtures use this helper. */
export function recordFixtureRead(state: ReadFileState, path: string): void {
  const content = readFileSync(path);
  const info = statSync(path, { bigint: true });
  state.record(
    path,
    Math.floor(Number(info.mtimeNs) / 1e6),
    fileVersion(info, content.length, createHash("sha256").update(content).digest("hex")),
  );
}

export async function recordSnapshotRead(state: ReadFileState, path: string): Promise<void> {
  const snapshot = await readFileSnapshot(path);
  state.record(path, Math.floor(Number(snapshot.version.mtimeNs) / 1e6), snapshot.version);
}
