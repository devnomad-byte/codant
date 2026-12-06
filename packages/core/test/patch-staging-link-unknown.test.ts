import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
} from "node:fs";
import type * as FileIO from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { expect, it, vi } from "vitest";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";

import { FilePublicationFailure } from "../src/ant/edit-tools.js";
import { applyPatch } from "../src/ant/patch-apply.js";
import { ReadFileState } from "../src/ant/scout.js";

const fixtureState = vi.hoisted(() => ({
  root: "",
  linkCalls: 0,
  renameCalls: 0,
  unlinkCalls: 0,
  failure: new Error("simulated link failure after directory replacement"),
}));

// Exercise only the legacy path whose filesystem calls this fixture controls.
vi.mock("../src/ant/windows-exclusive-publication.js", async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPublication>()),
  createWindowsExclusivePublication: () => undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FileIO>();
  return {
    ...actual,
    link: async (source: unknown, target: unknown) => {
      fixtureState.linkCalls += 1;
      if (typeof source !== "string" || typeof target !== "string")
        throw new Error("Fixture only accepts string paths");
      const root = fixtureState.root;
      const parent = resolve(root, "parent");
      const parked = resolve(root, "parent-parked");
      const stage = resolve(source);
      const rootInfo = lstatSync(root);
      const parentInfo = lstatSync(parent);
      const stageInfo = lstatSync(stage);
      if (
        !rootInfo.isDirectory() ||
        rootInfo.isSymbolicLink() ||
        realpathSync(root) !== root ||
        !parentInfo.isDirectory() ||
        parentInfo.isSymbolicLink() ||
        realpathSync(parent) !== parent ||
        dirname(parent) !== root ||
        dirname(parked) !== root ||
        existsSync(parked) ||
        dirname(stage) !== parent ||
        !basename(stage).endsWith(".patch-staging") ||
        !stageInfo.isFile() ||
        stageInfo.isSymbolicLink() ||
        realpathSync(stage) !== stage ||
        resolve(target) !== join(parent, "new.txt")
      )
        throw new Error("Link fixture refused paths outside its dedicated directory");
      // The substitute does not issue a real link. It moves only this fresh fixture's parent.
      renameSync(parent, parked);
      mkdirSync(parent);
      throw fixtureState.failure;
    },
    rename: async () => {
      fixtureState.renameCalls += 1;
      throw new Error("Fixture forbids target publication");
    },
    unlink: async () => {
      fixtureState.unlinkCalls += 1;
      throw new Error("Fixture forbids source removal");
    },
  };
});

it("does not claim a retained staging path when a dispatched link fails after parent replacement", async () => {
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Patch link fixtures must be placed on D: on this Windows host");
  const root = realpathSync(mkdtempSync(join(base, "codant-patch-link-unknown-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture root is outside its selected base");
  fixtureState.root = root;
  mkdirSync(join(root, "parent"));
  const changed = new Map<string, { backupPath?: string }>();
  const result = await applyPatch(
    "*** Begin Patch\n*** Add File: parent/new.txt\n+new\n*** End Patch",
    {
      workspaceRoot: root,
      backupDir: join(root, "backup"),
      readFileState: new ReadFileState(),
      changed,
    },
  );

  expect(fixtureState.linkCalls).toBe(1);
  expect(fixtureState.renameCalls).toBe(0);
  expect(fixtureState.unlinkCalls).toBe(0);
  expect(result.ok).toBe(false);
  expect(result.publicationUnknown).toBe(true);
  expect(result.outcomes).toHaveLength(1);
  expect(result.outcomes[0]).toMatchObject({
    status: "failed",
    targetPublished: false,
    targetPublicationUnknown: true,
    sourceRemoved: false,
    stagingState: "unconfirmed",
  });
  const failure = result.failures[0]?.cause;
  expect(failure).toBeInstanceOf(FilePublicationFailure);
  if (!(failure instanceof FilePublicationFailure)) throw new Error("Missing publication failure");
  expect(failure.cause).toBe(fixtureState.failure);
  expect(failure.publication).toBe("unknown");
  expect(failure.confirmClose).toBeUndefined();
  expect(result.outcomes[0]?.stagingPath).toBe(failure.stagingPath);
  expect(existsSync(failure.stagingPath)).toBe(false);
  expect(existsSync(join(root, "parent", "new.txt"))).toBe(false);
  expect(readFileSync(join(root, "parent-parked", basename(failure.stagingPath)), "utf8")).toBe(
    "new\n",
  );
  expect(changed.size).toBe(0);
}); // The fixture remains on D:; no filesystem cleanup or real link is performed.
