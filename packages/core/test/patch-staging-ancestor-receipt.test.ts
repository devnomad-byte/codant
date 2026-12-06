import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import type * as FileIO from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";

import { FilePublicationFailure } from "../src/ant/edit-tools.js";
import { commitPatch } from "../src/ant/patch-commit.js";
import { planPatch } from "../src/ant/patch-plan.js";
import { ReadFileState } from "../src/ant/scout.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

const fixtureState = vi.hoisted(() => ({
  root: "",
  stages: [] as {
    path: string;
    closed: boolean;
    closeAttempts: number;
    closeOriginal: () => Promise<void>;
  }[],
  links: 0,
  renames: 0,
  unlinks: 0,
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
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = args[0];
      const staging =
        typeof path === "string" &&
        (path.endsWith(".patch-staging") || path.endsWith(".tmp")) &&
        args[1] === "wx";
      if (staging && typeof path === "string") {
        const part = relative(fixtureState.root, path);
        if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
          throw new Error("Staging path escaped its dedicated fixture");
      }
      const handle = await actual.open(...args);
      if (staging && typeof path === "string") {
        const record = {
          path,
          closed: false,
          closeAttempts: 0,
          closeOriginal: handle.close.bind(handle),
        };
        fixtureState.stages.push(record);
        handle.close = async () => {
          record.closeAttempts += 1;
          if (record.closeAttempts !== 1) throw new Error("Staging close was attempted twice");
          await record.closeOriginal();
          record.closed = true;
        };
      }
      return handle;
    },
    link: async () => {
      fixtureState.links += 1;
      throw new Error("Fixture forbids target publication");
    },
    rename: async () => {
      fixtureState.renames += 1;
      throw new Error("Fixture forbids target publication");
    },
    unlink: async () => {
      fixtureState.unlinks += 1;
      throw new Error("Fixture forbids source removal");
    },
  };
});

beforeEach(() => {
  if (fixtureState.stages.length)
    throw new Error("Previous staging handles were not accounted for");
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Patch staging fixtures must be placed on D: on this Windows host");
  const root = realpathSync(mkdtempSync(join(base, "codant-patch-stage-ancestor-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture root is outside its selected base");
  fixtureState.root = root;
  fixtureState.links = 0;
  fixtureState.renames = 0;
  fixtureState.unlinks = 0;
});

afterEach(async () => {
  const errors: unknown[] = [];
  for (const stage of fixtureState.stages) {
    if (!stage.closed && stage.closeAttempts === 0) {
      try {
        await stage.closeOriginal();
        stage.closed = true;
        errors.push(new Error("Product did not close the original staging handle"));
      } catch (error) {
        errors.push(error);
      }
    }
    if (!stage.closed || stage.closeAttempts !== 1)
      errors.push(new Error("Staging handle close was not confirmed exactly once"));
  }
  if (fixtureState.links || fixtureState.renames || fixtureState.unlinks)
    errors.push(new Error("A forbidden publication or source removal was attempted"));
  fixtureState.stages.length = 0;
  if (errors.length) throw new AggregateError(errors, "Staging fixture did not finish safely");
}); // All fixture evidence remains on D:; no filesystem cleanup runs here.

/** Only move a fresh direct-child directory to another absent direct child of this fixture. */
function replaceFixtureParent(root: string): void {
  const original = resolve(root, "parent");
  const parked = resolve(root, "parent-parked");
  const rootInfo = lstatSync(root);
  const originalInfo = lstatSync(original);
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    realpathSync(root) !== root ||
    !originalInfo.isDirectory() ||
    originalInfo.isSymbolicLink() ||
    realpathSync(original) !== original ||
    dirname(original) !== root ||
    dirname(parked) !== root ||
    existsSync(parked)
  )
    throw new Error("Directory move was not confined to the dedicated fixture");
  renameSync(original, parked);
  mkdirSync(original);
}

it.for([
  { kind: "add", afterOpen: true },
  { kind: "add", afterOpen: false },
  { kind: "update", afterOpen: false },
] as const)(
  "$kind afterOpen=$afterOpen reports an unconfirmed stage on guard rejection",
  async ({ kind, afterOpen }, { skip }) => {
    const root = fixtureState.root;
    const parent = join(root, "parent");
    const target = join(parent, "item.txt");
    mkdirSync(parent);
    const readFileState = new ReadFileState();
    if (kind === "update") {
      writeFileSync(target, "old\n");
      recordFixtureRead(readFileState, target);
    }
    let switched = false;
    const guardRejection = new Error("simulated beforeWrite rejection after staging open");
    const ctx = {
      workspaceRoot: root,
      backupDir: join(root, "backup"),
      readFileState,
      changed: new Map<string, { backupPath?: string }>(),
      beforeWrite: () => {
        const stage = fixtureState.stages[0];
        if (!switched && stage !== undefined && stage.closed !== afterOpen) {
          if (afterOpen) {
            // Windows does not permit this directory rename while the original file is open.
            switched = true;
            throw guardRejection;
          }
          replaceFixtureParent(root);
          switched = true;
        }
      },
    };
    const text =
      kind === "add"
        ? "*** Begin Patch\n*** Add File: parent/item.txt\n+new\n*** End Patch"
        : "*** Begin Patch\n*** Update File: parent/item.txt\n@@\n-old\n+new\n*** End Patch";
    const planned = await planPatch(text, ctx);
    if (!planned.ok) throw new Error("Fixture patch did not plan");
    if (
      !afterOpen &&
      planned.plan.operations.some((op) => op.ancestors.some((item) => item.state === "unknown"))
    )
      skip("This filesystem does not provide a usable directory identity");
    const result = await commitPatch(planned.plan, ctx);
    const stage = fixtureState.stages[0];
    if (stage === undefined) throw new Error("Staging was not opened");
    expect(switched).toBe(true);
    expect(stage.closed).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({
      status: "failed",
      targetPublished: false,
      sourceRemoved: false,
      stagingPath: stage.path,
      stagingState: "unconfirmed",
    });
    const failure = result.failures[0]?.cause;
    expect(failure).toBeInstanceOf(FilePublicationFailure);
    if (!(failure instanceof FilePublicationFailure))
      throw new Error("Missing publication failure");
    expect(failure.publication).toBe("notDispatched");
    expect(failure.confirmClose).toBeUndefined();
    expect(result.publicationUnknown).toBeUndefined();
    expect(existsSync(target)).toBe(false);
    if (afterOpen) {
      expect(failure.cause).toBe(guardRejection);
      expect(readFileSync(stage.path, "utf8")).toBe("");
    } else {
      expect(existsSync(stage.path)).toBe(false);
      expect(readFileSync(join(root, "parent-parked", basename(stage.path)), "utf8")).toBe("new\n");
    }
    if (kind === "update") {
      expect(readFileSync(join(root, "parent-parked", "item.txt"), "utf8")).toBe("old\n");
      const backupPath = result.outcomes[0]?.backupPath;
      if (backupPath === undefined) throw new Error("Original backup receipt was not preserved");
      expect(failure.backupPath).toBe(backupPath);
      expect(readFileSync(backupPath, "utf8")).toBe("old\n");
    }
    expect(ctx.changed.size).toBe(0);
  },
);
