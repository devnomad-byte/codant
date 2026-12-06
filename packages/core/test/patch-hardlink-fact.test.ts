import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { expect, it, vi } from "vitest";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";

import { FilePublicationFailure } from "../src/ant/edit-tools.js";
import { applyPatch } from "../src/ant/patch-apply.js";
import { ReadFileState } from "../src/ant/scout.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

// Exercise the supported fallback when native publication is unavailable before dispatch.
vi.mock("../src/ant/windows-exclusive-publication.js", async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPublication>()),
  createWindowsExclusivePublication: () => undefined,
}));

function fixture() {
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Patch fact fixtures must be placed on D: on this Windows host");
  const root = realpathSync(mkdtempSync(join(base, "codant-patch-link-fact-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture root escaped its dedicated base");
  const failure = new Error("fixture post-publication observation failed");
  return {
    root,
    failure,
    ctx: {
      workspaceRoot: root,
      backupDir: join(root, "backup"),
      readFileState: new ReadFileState(),
      changed: new Map<string, { backupPath?: string }>(),
      changes: {
        prepare: async () => ({
          confirm: async () => {
            throw failure;
          },
        }),
      },
    },
  };
}

it("retains the confirmed hard-link fact when Add publication succeeds and observation fails", async () => {
  const { root, failure, ctx } = fixture();
  const result = await applyPatch(
    "*** Begin Patch\n*** Add File: new.txt\n+new\n*** End Patch",
    ctx,
  );
  expect(result.ok).toBe(false);
  expect(result.outcomes[0]).toMatchObject({
    targetPublished: true,
    stagingState: "unconfirmed",
    hardLinkPublished: true,
  });
  const error = result.failures[0]?.cause;
  expect(error).toBeInstanceOf(FilePublicationFailure);
  if (!(error instanceof FilePublicationFailure))
    throw new Error("Missing original publication failure");
  expect(error.cause).toBe(failure);
  const target = join(root, "new.txt");
  expect(readFileSync(target, "utf8")).toBe("new\n");
  const targetInfo = statSync(target, { bigint: true });
  const stageInfo = statSync(error.stagingPath, { bigint: true });
  expect([stageInfo.dev, stageInfo.ino]).toEqual([targetInfo.dev, targetInfo.ino]);
});

it("does not invent a hard-link fact for an Update published by rename", async () => {
  const { root, failure, ctx } = fixture();
  const target = join(root, "existing.txt");
  writeFileSync(target, "old\n");
  recordFixtureRead(ctx.readFileState, target);
  const result = await applyPatch(
    "*** Begin Patch\n*** Update File: existing.txt\n@@\n-old\n+new\n*** End Patch",
    ctx,
  );
  expect(result.ok).toBe(false);
  expect(result.outcomes[0]).toMatchObject({ targetPublished: true, stagingState: "unconfirmed" });
  expect(result.outcomes[0]?.hardLinkPublished).toBeUndefined();
  const error = result.failures[0]?.cause;
  expect(error).toBeInstanceOf(FilePublicationFailure);
  if (!(error instanceof FilePublicationFailure))
    throw new Error("Missing original publication failure");
  expect(error.cause).toBe(failure);
  expect(error.hardLinkPublished).toBe(false);
  expect(existsSync(error.stagingPath)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("new\n");
});

// Fixture IO is confined to new D-drive directories; no cleanup, subprocess or model runs here.
