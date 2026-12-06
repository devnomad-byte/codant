import { mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HuntArtifactReader, HuntInventoryChanged } from "../src/hunt-artifact-reader.js";

const boundary = vi.hoisted(() => ({
  afterStat: undefined as ((path: string) => Promise<void>) | undefined,
  beforeOpen: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return {
    ...fs,
    lstat: async (path: string, options: { bigint: true }) => {
      try {
        return await fs.lstat(path, options);
      } finally {
        await boundary.afterStat?.(path);
      }
    },
    opendir: async (path: string, options: Parameters<typeof fs.opendir>[1]) => {
      await boundary.beforeOpen?.(path);
      return fs.opendir(path, options);
    },
  };
});

// Use real filesystem identity, directory handles and versions. Native owner checks
// have their own tests and are outside this ordering regression.
vi.mock("@codant/core/platform", () => ({
  assertGitSourceOwnership: () => Promise.resolve(),
  assertPrivateRuntimePath: () => Promise.resolve(),
  filesystemPathKey: (path: string) => (process.platform === "win32" ? path.toLowerCase() : path),
}));

describe("HuntArtifactReader namespace stability", () => {
  let fixture: string;
  let temporaryRoot: string;
  let root: string;
  let reader: HuntArtifactReader;

  beforeEach(async () => {
    temporaryRoot = await realpath(tmpdir());
    fixture = await mkdtemp(join(temporaryRoot, "codant-inventory-"));
    root = join(fixture, "data");
    await mkdir(root);
    reader = new HuntArtifactReader(root, () => {});
  });

  afterEach(async () => {
    boundary.afterStat = undefined;
    boundary.beforeOpen = undefined;
    if (dirname(await realpath(fixture)) !== temporaryRoot) throw new Error("Unsafe fixture path");
    await rm(fixture, { recursive: true, force: true });
  });

  it("allows first creation of unrelated logs while checking a missing inventory directory", async () => {
    boundary.afterStat = async (path) => {
      if (path !== join(root, "artifacts")) return;
      boundary.afterStat = undefined;
      await mkdir(join(root, "logs"));
      await utimes(root, new Date(2000, 0, 1), new Date(2000, 0, 1));
    };

    await expect(reader.locations()).resolves.toMatchObject({ locations: [] });
    expect(reader.resourcesConfirmed).toBe(true);
  });

  it("rejects changes to the first category while reading the second", async () => {
    const artifacts = join(root, "artifacts");
    const worktrees = join(root, "worktrees");
    await mkdir(artifacts);
    await mkdir(worktrees);
    boundary.beforeOpen = async (path) => {
      if (path !== worktrees) return;
      await mkdir(join(artifacts, "new-artifact"));
      await utimes(artifacts, new Date(2000, 0, 1), new Date(2000, 0, 1));
    };

    await expect(reader.locations()).rejects.toBeInstanceOf(HuntInventoryChanged);
    expect(reader.resourcesConfirmed).toBe(true);
  });

  it("rejects a missing category that appears during the scan", async () => {
    const worktrees = join(root, "worktrees");
    await mkdir(worktrees);
    boundary.beforeOpen = async (path) => {
      if (path === worktrees) await mkdir(join(root, "artifacts"));
    };

    await expect(reader.locations()).rejects.toBeInstanceOf(HuntInventoryChanged);
    expect(reader.resourcesConfirmed).toBe(true);
  });

  it("rejects a replacement data root with the same name", async () => {
    boundary.afterStat = async (path) => {
      if (path !== join(root, "worktrees")) return;
      boundary.afterStat = undefined;
      await rename(root, join(fixture, "original-data"));
      await mkdir(root);
    };

    await expect(reader.locations()).rejects.toBeInstanceOf(HuntInventoryChanged);
    expect(reader.resourcesConfirmed).toBe(true);
  });

  it("keeps an original manifest readable during unrelated root changes", async () => {
    const artifact = join(root, "artifacts", "original");
    await mkdir(artifact, { recursive: true });
    const manifest = join(artifact, "manifest.jsonl");
    await writeFile(manifest, "{}\n");
    const [location] = (await reader.locations()).locations;
    if (location === undefined) throw new Error("Fixture did not produce an artifact");
    boundary.afterStat = async (path) => {
      if (path !== manifest) return;
      boundary.afterStat = undefined;
      await mkdir(join(root, "logs"));
      await utimes(root, new Date(2000, 0, 1), new Date(2000, 0, 1));
    };

    await expect(reader.manifest(location, () => {})).resolves.toMatchObject({
      records: 1,
      bytes: 3,
    });
    expect(reader.resourcesConfirmed).toBe(true);
  });
});
