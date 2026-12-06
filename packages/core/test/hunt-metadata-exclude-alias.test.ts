import { createHash } from "node:crypto";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { ownedFileFacts, sameOwnedFileMetadata } from "../src/ant/file-version.js";
import type { GitMetadataDescriptor, GitMetadataProof } from "../src/ant/hunt-git-context.js";
import type { HuntGit } from "../src/ant/hunt-git.js";
import { HuntSnapshotIO, type Held } from "../src/ant/hunt-snapshot-io.js";
import type { GitSourceLayout } from "../src/ant/hunt-snapshot-layout.js";
import { HuntSnapshotMetadata } from "../src/ant/hunt-snapshot-metadata.js";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codant-exclude-alias-")));
  const path = join(root, "exclude");
  const content = Buffer.from("build/\n*.local\n");
  await writeFile(path, content, { flag: "wx" });
  const handles = new Set<Held>();
  const operations = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  const physical = new HuntSnapshotIO({
    handles,
    operations,
    guard() {},
    notify() {},
    rejectIO: (_operation, error) => failures.push(error),
    rejectClose: (error) => failures.push(error),
  });
  // Only Git's issuer is replaced. Metadata, original FD reads and closure use real FS.
  const source = Object.freeze({ sourceRoot: root }) as GitSourceLayout;
  const issued = new Set<GitMetadataDescriptor>();
  const descriptor = (
    purpose: GitMetadataDescriptor["purpose"],
    privatePath: string,
    overrides: Partial<GitMetadataDescriptor> = {},
  ): GitMetadataDescriptor => {
    const value = Object.freeze({
      purpose,
      privatePath,
      source,
      sourcePath: path,
      allowDirectory: true,
      ...overrides,
    });
    issued.add(value);
    return value;
  };
  const assertIssued = (value: GitMetadataDescriptor): void => {
    if (!issued.has(value)) throw new Error("unissued fixture route");
  };
  const git = {
    assertMetadataDescriptor: assertIssued,
    assertMetadataDescriptorCurrent: assertIssued,
    assertMetadataTargetPath(value: GitMetadataDescriptor, target: string) {
      assertIssued(value);
      expect(target).toBe(path);
    },
  } as unknown as HuntGit;
  const proofs: GitMetadataProof[] = [];
  let reads = 0;
  let retains = 0;
  let reserved = 0;
  const snapshot = new HuntSnapshotMetadata({
    physical,
    initialize: async () => {},
    guard() {},
    metadata() {},
    reserve: (bytes) => {
      reserved += bytes;
    },
    facts: ownedFileFacts,
    same: sameOwnedFileMetadata,
    async read(named, facts, bytes, boundary) {
      expect(named).toBe(path);
      const held = await physical.acquire(() => open(named, "r"));
      try {
        await boundary();
        const file = await held.opening;
        if (!("readFile" in file)) throw new Error("fixture expected file FD");
        expect(
          sameOwnedFileMetadata(ownedFileFacts(facts), await file.stat({ bigint: true })),
        ).toBe(true);
        const actual = await file.readFile();
        expect(actual.length).toBe(bytes.length);
        bytes.set(actual);
        reads++;
        await boundary();
        return { bytes: actual.length, sha256: createHash("sha256").update(actual).digest("hex") };
      } finally {
        await physical.close(held);
      }
    },
    record: async (proof) => {
      proofs.push(proof);
    },
    beginRetain: () => {
      retains++;
    },
  });
  return {
    root,
    path,
    content,
    git,
    descriptor,
    snapshot,
    proofs,
    counts: () => ({ reads, retains, reserved }),
    async close() {
      await Promise.allSettled([...operations]);
      expect(handles.size).toBe(0);
      expect(operations.size).toBe(0);
      expect(failures).toEqual([]);
      // Delete only this newly created, canonical, dedicated test directory.
      if (resolve(root) !== root || (await realpath(root)) !== root)
        throw new Error("fixture cleanup root changed");
      await rm(root, { recursive: true });
    },
  };
}

describe("same-file info/exclude and core.excludesFile", () => {
  it.each(["exclude", "excludes"] as const)(
    "captures both private routes, %s first",
    async (first) => {
      const f = await fixture();
      try {
        const local = f.descriptor("exclude", "common/info/exclude");
        const global = f.descriptor("excludes", "common/codant-excludes/global-ignore");
        const ordered: [GitMetadataDescriptor, GitMetadataDescriptor] =
          first === "exclude" ? [local, global] : [global, local];
        const pending = ordered.map((route) => f.snapshot.capture(f.git, route));
        expect(f.snapshot.capture(f.git, ordered[0])).toBe(pending[0]);
        expect(f.snapshot.capture(f.git, ordered[1])).toBe(pending[1]);
        const captured = await Promise.all(pending);
        expect(captured[0]).not.toBe(captured[1]);
        captured.forEach((value, i) => {
          const route = ordered[i];
          if (route === undefined) throw new Error("missing fixture route");
          f.snapshot.assertCaptured(value);
          expect(value.descriptor).toBe(route);
          expect(value.proof.privatePath).toBe(route.privatePath);
          expect(value.proof.purpose).toBe(route.purpose);
          expect(value.proof.resourcesClosed).toBe(true);
          expect(value.bytes).toEqual(f.content);
        });
        expect(f.proofs).toHaveLength(2);
        expect(f.counts()).toEqual({ reads: 2, retains: 2, reserved: 2 * f.content.length });
        await f.snapshot.check();
        await writeFile(f.path, "changed after capture");
        await expect(f.snapshot.check()).rejects.toThrow("版本");
      } finally {
        await f.close();
      }
    },
  );

  it("keeps incompatible purpose, source and private-route aliases denied", async () => {
    const f = await fixture();
    try {
      await f.snapshot.capture(f.git, f.descriptor("exclude", "common/info/exclude"));
      const otherSource = f.descriptor("excludes", "global", {
        source: Object.freeze({ sourceRoot: f.root }) as GitSourceLayout,
      });
      const aliases = [
        otherSource,
        f.descriptor("excludes", "global", { allowDirectory: false }),
        f.descriptor("exclude", "another-private-path"),
        f.descriptor("index", "common/index"),
      ];
      for (const alias of aliases)
        expect(() => f.snapshot.capture(f.git, alias)).toThrow("路由别名冲突");
      expect(() => f.snapshot.capture(f.git, { ...otherSource })).toThrow("unissued");
      expect(f.counts().reads).toBe(1);
      await f.snapshot.check();
    } finally {
      await f.close();
    }
  });
});
