import { createHash } from "node:crypto";
import { mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { read_file } from "../src/ant/tools.js";
import type { ToolContext } from "../src/ant/tools.js";
import { ownedFileFacts } from "../src/ant/file-version.js";
import { HuntExecutionFilesystem } from "../src/ant/hunt-execution-filesystem.js";
import { HuntSnapshotIO, type Held } from "../src/ant/hunt-snapshot-io.js";
import type {
  GitWorkingBaseline,
  WorkingBaselineEntry,
} from "../src/ant/hunt-snapshot-baseline.js";
import { readToolText } from "../src/ant/tool-read.js";
import type * as Platform from "../src/platform.js";

vi.mock("../src/platform.js", async (load) => ({
  ...(await load<typeof Platform>()),
  assertPrivateRuntimePath: async () => undefined,
}));

describe("project memory read observation", () => {
  it("observes only a complete faithful read of the admitted source", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "codant-memory-read-"));
    const path = "约定 file.txt";
    const filename = join(workspaceRoot, path);
    const original = "保留换行\r\n第二行\n";
    await writeFile(filename, original);
    const sha256 = createHash("sha256").update(original).digest("hex");
    const proof = {
      path,
      bytes: Buffer.byteLength(original),
      sha256,
      artifactId: "artifact-id",
      baselineSHA256: "a".repeat(64),
    };
    const observe = vi.fn(async () => proof);
    const originalReadFile = vi.fn(async () => observe);
    const context: ToolContext = { workspaceRoot, originalReadFile };

    const full = await read_file.execute({ path }, context);
    expect(full.projectMemoryRead).toEqual(proof);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ digest: sha256 }));
    expect(originalReadFile).toHaveBeenCalledWith(path, expect.stringContaining(path));

    for (const args of [
      { path, offset: 2 },
      { path, limit: 1 },
    ]) {
      expect((await read_file.execute(args, context)).projectMemoryRead).toBeUndefined();
    }
    await writeFile(filename, Buffer.from([0xff]));
    expect((await read_file.execute({ path }, context)).projectMemoryRead).toBeUndefined();
    await writeFile(filename, "a".repeat(9_000));
    expect((await read_file.execute({ path }, context)).projectMemoryRead).toBeUndefined();
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("keeps the ordinary tool result when optional provenance cannot be confirmed", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "codant-memory-read-"));
    const path = "note.txt";
    await writeFile(join(workspaceRoot, path), "ordinary read");
    const result = await read_file.execute({ path }, {
      workspaceRoot,
      originalReadFile: async () => async () => {
        throw new Error("source no longer matches");
      },
    } satisfies ToolContext);
    expect(result.output).toBe("1\tordinary read");
    expect(result.projectMemoryRead).toBeUndefined();
  });

  it("checks the copied execution file after the preparation action closes", async () => {
    const artifactRoot = await realpath(await mkdtemp(join(tmpdir(), "codant-memory-read-")));
    const handles = new Set<Held>();
    const operations = new Set<Promise<unknown>>();
    const failedIO = vi.fn();
    let prepared = false;
    const guard = (): void => {
      if (prepared) throw new Error("preparation settled");
    };
    const filesystem = new HuntExecutionFilesystem({
      artifactRoot,
      physical: new HuntSnapshotIO({
        handles,
        operations,
        guard,
        notify: () => {},
        rejectIO: failedIO,
        rejectClose: failedIO,
      }),
      guard,
      runtimeGuard: () => {},
      metadata: () => {},
      assertEntry: () => {},
      facts: ownedFileFacts,
    });
    const execution = await filesystem.directory(join(artifactRoot, "execution"));
    const baselineDirectory = await filesystem.directory(join(artifactRoot, "baseline"));
    const original = Buffer.from("original content");
    const payload = await filesystem.writeMetadata(join(baselineDirectory, "0.blob"), original);
    const entry: WorkingBaselineEntry = {
      kind: "snapshot-entry",
      path: "note.txt",
      pathBytes: Buffer.from("note.txt").toString("base64"),
      type: "file",
      mode: payload.mode,
      version: { dev: "0", ino: "0", size: String(original.length), mtimeNs: "0", ctimeNs: "0" },
      payload: { path: payload.path, bytes: payload.bytes, sha256: payload.sha256 },
      resourcesClosed: true,
    };
    const baseline: GitWorkingBaseline = {
      sourceRoot: artifactRoot,
      payloadRoot: baselineDirectory,
      entries: [entry],
      sha256: "a".repeat(64),
      baselineComplete: true,
      assertCurrent: guard,
      assert: guard,
      check: async () => guard(),
    };
    const source = await filesystem.copy(baseline, entry, join(execution, "note.txt"));
    expect(source.path).toBe(join(execution, "note.txt"));
    prepared = true;
    expect(await filesystem.matchesOriginalRead(execution, source)).toBe(true);
    const read = await readToolText(source.path, 100, { remainingBytes: 100 });
    expect(await filesystem.matchesOriginalRead(execution, source, read.version)).toBe(true);
    await rename(source.path, join(execution, "moved.txt"));
    await expect(
      filesystem.matchesOriginalRead(execution, source, read.version),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(failedIO).not.toHaveBeenCalled();
    expect([handles.size, operations.size]).toEqual([0, 0]);
  });
});
