import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { expect, it } from "vitest";

import { applyPatch } from "../src/ant/patch-apply.js";
import { ReadFileState } from "../src/ant/scout.js";
import {
  createWindowsExclusivePublication,
  WindowsExclusivePublicationFailure,
} from "../src/ant/windows-exclusive-publication.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

function fixture() {
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Windows publication fixtures must be placed on D: on this host");
  const root = realpathSync(mkdtempSync(join(base, "codant-native-publish-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Publication fixture escaped its base");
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

const windows = it.skipIf(process.platform !== "win32");

windows(
  "publishes multiple additions in a new shared directory without retained hard links",
  async () => {
    const { root, ctx } = fixture();
    const result = await applyPatch(
      "*** Begin Patch\n*** Add File: nested/one.txt\n+one\n*** Add File: nested/two.txt\n+two\n*** End Patch",
      ctx,
    );
    expect(result.ok, JSON.stringify(result.failures)).toBe(true);
    expect(readFileSync(join(root, "nested", "one.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(root, "nested", "two.txt"), "utf8")).toBe("two\n");
    expect(
      readdirSync(join(root, "nested")).filter((name) => name.endsWith(".patch-staging")),
    ).toEqual([]);
    expect(statSync(join(root, "nested", "one.txt"), { bigint: true }).nlink).toBe(1n);
    expect(
      result.outcomes.every(
        (outcome) => outcome.targetPublished && outcome.stagingPath === undefined,
      ),
    ).toBe(true);
  },
);

windows("moves a read source after native target publication and retains its backup", async () => {
  const { root, ctx } = fixture();
  const source = join(root, "old.txt");
  writeFileSync(source, "old\n");
  recordFixtureRead(ctx.readFileState, source);
  const result = await applyPatch(
    "*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n@@\n-old\n+new\n*** End Patch",
    ctx,
  );
  expect(result.ok, JSON.stringify(result.failures)).toBe(true);
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("new\n");
  expect(result.outcomes[0]?.sourceRemoved).toBe(true);
  const backup = result.outcomes[0]?.backupPath;
  if (backup === undefined) throw new Error("Move backup was not recorded");
  expect(readFileSync(backup, "utf8")).toBe("old\n");
  expect(readdirSync(root).filter((name) => name.endsWith(".patch-staging"))).toEqual([]);
});

windows("does not write or publish into a different resolved directory", async ({ skip }) => {
  const { root } = fixture();
  const approved = join(root, "approved");
  const other = join(root, "other");
  const junction = join(root, "route");
  mkdirSync(approved);
  mkdirSync(other);
  try {
    symlinkSync(other, junction, "junction");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["EPERM", "EACCES", "ENOTSUP"].includes(String(error.code))
    )
      skip("This fixture cannot create a junction");
    throw error;
  }
  const stageName = `.${randomUUID()}.patch-staging`;
  const native = createWindowsExclusivePublication(
    join(junction, stageName),
    join(junction, "target.txt"),
    realpathSync.native(approved),
  );
  if (native === undefined) throw new Error("Expected native Windows publication capability");
  const failure: unknown = await native.publish("private fixture data\n").then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(WindowsExclusivePublicationFailure);
  if (!(failure instanceof WindowsExclusivePublicationFailure))
    throw new Error("Missing native refusal");
  expect(failure.publication).toBe("notDispatched");
  expect(failure.stagingState).toBe("unconfirmed");
  expect(existsSync(join(other, "target.txt"))).toBe(false);
  expect(readFileSync(join(other, stageName), "utf8")).toBe("");
});

windows("retains an empty stage when authorization stops after creation", async () => {
  const { root } = fixture();
  const stage = join(root, `.${randomUUID()}.patch-staging`);
  const target = join(root, "target.txt");
  const native = createWindowsExclusivePublication(stage, target, realpathSync.native(root));
  if (native === undefined) throw new Error("Expected native Windows publication capability");
  const revoked = new Error("fixture authorization revoked");
  const failure: unknown = await native
    .publish("not published\n", () => {
      if (existsSync(stage)) throw revoked;
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(failure).toBeInstanceOf(WindowsExclusivePublicationFailure);
  if (!(failure instanceof WindowsExclusivePublicationFailure))
    throw new Error("Missing native refusal");
  expect(failure.cause).toBe(revoked);
  expect(failure.publication).toBe("notDispatched");
  expect(existsSync(target)).toBe(false);
  expect(readFileSync(stage, "utf8")).toBe("");
});

windows("does not overwrite a target created before the native rename", async () => {
  const { root } = fixture();
  const stage = join(root, `.${randomUUID()}.patch-staging`);
  const target = join(root, "target.txt");
  const data = "planned\n";
  const native = createWindowsExclusivePublication(stage, target, realpathSync.native(root));
  if (native === undefined) throw new Error("Expected native Windows publication capability");
  const failure: unknown = await native
    .publish(data, () => {
      if (
        existsSync(stage) &&
        statSync(stage).size === Buffer.byteLength(data) &&
        !existsSync(target)
      )
        writeFileSync(target, "concurrent\n", { flag: "wx" });
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(failure).toBeInstanceOf(WindowsExclusivePublicationFailure);
  if (!(failure instanceof WindowsExclusivePublicationFailure))
    throw new Error("Missing native collision");
  expect(failure.publication).toBe("notPublished");
  expect(readFileSync(target, "utf8")).toBe("concurrent\n");
  expect(readFileSync(stage, "utf8")).toBe(data);
});

// All writes, junction creation and Move removal affect only newly created D-drive fixture children.
