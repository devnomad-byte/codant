import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { expect, it } from "vitest";

import { commitPatch } from "../src/ant/patch-commit.js";
import { planPatch } from "../src/ant/patch-plan.js";
import { ReadFileState } from "../src/ant/scout.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

// New fixture roots and their evidence remain on the selected test volume; no cleanup runs here.
function fixture() {
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  const root = realpathSync(mkdtempSync(join(base, "codant-patch-parent-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture root is outside its selected base");
  return {
    root,
    ctx: {
      workspaceRoot: root,
      backupDir: join(root, "backup"),
      readFileState: new ReadFileState(),
      changed: new Map<string, { backupPath?: string }>(),
    },
  };
}

function hasDirectoryIdentity(path: string): boolean {
  const info = statSync(path, { bigint: true });
  return info.dev >= 0n && info.ino > 0n;
}

/** Both renamed directories are newly created direct children of this fixture only. */
function replaceDirectory(root: string, originalName: string, replacementName: string) {
  const original = resolve(root, originalName);
  const replacement = resolve(root, replacementName);
  const parked = resolve(root, `${originalName}-parked`);
  const realRoot = realpathSync(root);
  for (const directory of [original, replacement]) {
    const part = relative(realRoot, directory);
    const info = lstatSync(directory);
    if (
      part === "" ||
      part === ".." ||
      part.startsWith(`..${sep}`) ||
      isAbsolute(part) ||
      dirname(directory) !== realRoot ||
      realpathSync(directory) !== directory ||
      !info.isDirectory() ||
      info.isSymbolicLink()
    )
      throw new Error("Directory move escaped the dedicated fixture");
  }
  if (dirname(parked) !== realRoot || existsSync(parked))
    throw new Error("Fixture parking destination is not a new direct child");
  renameSync(original, parked);
  renameSync(replacement, original);
}

it("does not add a file when its already-existing parent was replaced after planning", async ({
  skip,
}) => {
  const { root, ctx } = fixture();
  mkdirSync(join(root, "parent"));
  mkdirSync(join(root, "replacement"));
  if (!hasDirectoryIdentity(join(root, "parent"))) skip("Directory identity is unavailable");
  const planned = await planPatch(
    "*** Begin Patch\n*** Add File: parent/new.txt\n+data\n*** End Patch",
    ctx,
  );
  if (!planned.ok) throw new Error("The original fixture patch did not plan");
  replaceDirectory(root, "parent", "replacement");
  const result = await commitPatch(planned.plan, ctx);
  expect(result.ok).toBe(false);
  expect(result.failures[0]?.reason).toContain("身份");
  expect(existsSync(join(root, "parent", "new.txt"))).toBe(false);
  expect(existsSync(join(root, "parent-parked", "new.txt"))).toBe(false);
  expect(ctx.changed.size).toBe(0);
});

it("does not move a file into a replaced target parent", async ({ skip }) => {
  const { root, ctx } = fixture();
  mkdirSync(join(root, "source"));
  mkdirSync(join(root, "target"));
  mkdirSync(join(root, "replacement"));
  if (!hasDirectoryIdentity(join(root, "target"))) skip("Directory identity is unavailable");
  const source = join(root, "source", "old.txt");
  writeFileSync(source, "old\n");
  recordFixtureRead(ctx.readFileState, source);
  const planned = await planPatch(
    "*** Begin Patch\n*** Update File: source/old.txt\n*** Move to: target/new.txt\n@@\n-old\n+new\n*** End Patch",
    ctx,
  );
  if (!planned.ok) throw new Error("The original fixture move did not plan");
  replaceDirectory(root, "target", "replacement");
  const result = await commitPatch(planned.plan, ctx);
  expect(result.ok).toBe(false);
  expect(result.failures[0]?.reason).toContain("身份");
  expect(readFileSync(source, "utf8")).toBe("old\n");
  expect(existsSync(join(root, "target", "new.txt"))).toBe(false);
  expect(existsSync(join(root, "backup"))).toBe(false);
});

it("detects a replaced source parent even when its replacement links to the original file", async ({
  skip,
}) => {
  const { root, ctx } = fixture();
  mkdirSync(join(root, "source"));
  mkdirSync(join(root, "replacement"));
  mkdirSync(join(root, "target"));
  if (!hasDirectoryIdentity(join(root, "source"))) skip("Directory identity is unavailable");
  const source = join(root, "source", "old.txt");
  const linked = join(root, "replacement", "old.txt");
  writeFileSync(source, "old\n");
  linkSync(source, linked);
  recordFixtureRead(ctx.readFileState, source);
  const planned = await planPatch(
    "*** Begin Patch\n*** Update File: source/old.txt\n*** Move to: target/new.txt\n@@\n-old\n+new\n*** End Patch",
    ctx,
  );
  if (!planned.ok) throw new Error("The original fixture move did not plan");
  const before = statSync(source, { bigint: true });
  replaceDirectory(root, "source", "replacement");
  const after = statSync(source, { bigint: true });
  expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
  const result = await commitPatch(planned.plan, ctx);
  expect(result.ok).toBe(false);
  expect(result.failures[0]?.reason).toContain("身份");
  expect(readFileSync(source, "utf8")).toBe("old\n");
  expect(existsSync(join(root, "target", "new.txt"))).toBe(false);
});

it("allows two additions sharing a directory that did not exist during planning", async () => {
  const { root, ctx } = fixture();
  const planned = await planPatch(
    "*** Begin Patch\n*** Add File: nested/deep/one.txt\n+one\n*** Add File: nested/deep/two.txt\n+two\n*** End Patch",
    ctx,
  );
  if (!planned.ok) throw new Error("The nested fixture patch did not plan");
  const result = await commitPatch(planned.plan, ctx);
  expect(result.ok).toBe(true);
  expect(readFileSync(join(root, "nested", "deep", "one.txt"), "utf8")).toBe("one\n");
  expect(readFileSync(join(root, "nested", "deep", "two.txt"), "utf8")).toBe("two\n");
});
