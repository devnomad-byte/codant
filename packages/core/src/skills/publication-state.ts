import { lstat, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { sameFileMetadata } from "../ant/file-version.js";
import { ToolReadFailure } from "../ant/tool-read.js";
import type { ToolReadBudget } from "../ant/tool-read.js";
import {
  assertSkillPackageSnapshot,
  readSkillPackage,
  readSkillPackageFile,
  skillPackagePath,
} from "./bundle-read.js";
import type { SkillPackageObservation, SkillPackageSnapshot } from "./bundle-read.js";
import { skillBundleModesSchema } from "./bundle-modes.js";
import type { SkillBundleFileMode } from "./bundle-modes.js";
import { skillAssetDigest, SkillPackageError, validSkillName } from "./bundle.js";
import { assertSkillRead, SkillReadInterruption } from "./read.js";
import type { SkillReadContext } from "./read.js";

export interface SkillPublicationObserver {
  /** One host object is shared by every real Worker; never a module-global cache. */
  readonly revision: () => number;
  readonly changed: () => void;
}

const name = z.string().max(64).refine(validSkillName);
const actionId = z
  .string()
  .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
export const skillPublicationPointerSchema = z.strictObject({
  version: z.literal(1),
  name,
  actionId,
});
export const skillPublicationCompleteSchema = skillPublicationPointerSchema.extend({
  phase: z.literal("complete"),
  bundleVersion: z.string().regex(/^[a-f0-9]{64}$/),
  manifestDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .exactOptional(),
});

/** Fixed publication metadata retains portable modes across restart without freezing user edits. */
export async function readPublishedSkillPackage(
  anchor: string,
  namespace: string,
  name: string,
  context: SkillReadContext,
): Promise<SkillPackageSnapshot> {
  if (!validSkillName(name)) throw new SkillPackageError("publication-name");
  const budget = { remainingBytes: 515 * 1024 };
  const pointerPath = join(namespace, ".publish-state", name + ".json");
  let pointerFile: Awaited<ReturnType<typeof readSkillPackageFile>>;
  try {
    pointerFile = await readSkillPackageFile(anchor, pointerPath, context, budget, 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
    const snapshot = await readSkillPackage(anchor, join(namespace, name), context);
    try {
      await readSkillPackageFile(anchor, pointerPath, context, budget, 1024);
    } catch (current) {
      if ((current as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw current;
      assertSkillRead(context);
      return snapshot;
    }
    throw new SkillPackageError("publication-pointer-changed");
  }
  const decode = (bytes: Buffer): unknown =>
    JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  const pointer = skillPublicationPointerSchema.parse(decode(pointerFile.content));
  if (pointer.name !== name) throw new SkillPackageError("publication-pointer-name");
  const operation = join(dirname(namespace), "skill-operations", pointer.actionId);
  const status = await readSkillPackageFile(
    anchor,
    join(operation, "complete.json"),
    context,
    budget,
    1024,
  );
  const complete = skillPublicationCompleteSchema.parse(decode(status.content));
  if (complete.name !== name || complete.actionId !== pointer.actionId)
    throw new SkillPackageError("publication-complete-identity");
  const observations: SkillPackageObservation[] = [{ path: status.path, info: status.info }];
  let modes: readonly SkillBundleFileMode[] = [];
  if (complete.manifestDigest !== undefined) {
    const file = await readSkillPackageFile(
      anchor,
      join(operation, "bundle-manifest.json"),
      context,
      budget,
      512 * 1024,
    );
    if (skillAssetDigest(file.content) !== complete.manifestDigest)
      throw new SkillPackageError("publication-manifest-digest");
    const manifest = skillBundleModesSchema.parse(decode(file.content));
    if (manifest.bundleVersion !== complete.bundleVersion)
      throw new SkillPackageError("publication-manifest-version");
    modes = manifest.files;
    observations.push({ path: file.path, info: file.info });
  }
  const snapshot = await readSkillPackage(anchor, join(namespace, name), context, undefined, modes);
  const result = { ...snapshot, modeObservations: Object.freeze(observations) };
  await assertSkillPackageSnapshot(result, context);
  const current = await readSkillPackageFile(anchor, pointerPath, context, budget, 1024);
  if (
    !sameFileMetadata(pointerFile.info, current.info) ||
    !pointerFile.content.equals(current.content)
  )
    throw new SkillPackageError("publication-pointer-changed");
  assertSkillRead(context);
  return result;
}

async function checked<T>(context: SkillReadContext, run: () => Promise<T>): Promise<T> {
  assertSkillRead(context);
  const value = await run();
  assertSkillRead(context);
  return value;
}

/** Pending survives daemon restart; every status byte shares the original discovery budget. */
export async function readSkillPublications(
  namespace: string,
  anchor: string,
  context: SkillReadContext,
  budget: ToolReadBudget,
): Promise<{ blocked: Set<string>; complete: boolean }> {
  const blocked = new Set<string>();
  let root: string;
  try {
    root = await skillPackagePath(anchor, join(namespace, ".publish-state"), context);
  } catch (error) {
    if (error instanceof ToolReadFailure || error instanceof SkillReadInterruption) throw error;
    return { blocked, complete: (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" };
  }
  const before = await checked(context, () => lstat(root, { bigint: true }));
  if (!before.isDirectory()) return { blocked, complete: false };
  assertSkillRead(context);
  const directory = await opendir(root, { bufferSize: 16 });
  let complete = true;
  let failed = false;
  let failure: unknown;
  try {
    assertSkillRead(context);
    for (let count = 0; count <= 256; count++) {
      const entry = await checked(context, () => directory.read());
      if (entry === null) break;
      if (count === 256) {
        complete = false;
        break;
      }
      const candidate = entry.name.endsWith(".json") ? entry.name.slice(0, -5) : "";
      if (!validSkillName(candidate)) {
        complete = false;
        continue;
      }
      blocked.add(candidate);
      if (!entry.isFile()) continue;
      try {
        const file = await readSkillPackageFile(
          anchor,
          join(root, entry.name),
          context,
          budget,
          1024,
        );
        const pointer = skillPublicationPointerSchema.parse(
          JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.content)),
        );
        if (pointer.name !== candidate) continue;
        const status = await readSkillPackageFile(
          anchor,
          join(dirname(namespace), "skill-operations", pointer.actionId, "complete.json"),
          context,
          budget,
          1024,
        );
        const confirmed = skillPublicationCompleteSchema.parse(
          JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(status.content)),
        );
        if (confirmed.actionId === pointer.actionId && confirmed.name === pointer.name)
          blocked.delete(candidate);
      } catch (error) {
        if (error instanceof ToolReadFailure || error instanceof SkillReadInterruption) throw error;
        // A known name is blocked, including exhausted budgets or invalid untrusted status bytes.
      }
    }
    const after = await checked(context, () => lstat(root, { bigint: true }));
    if (!sameFileMetadata(before, after)) complete = false;
    const current = await skillPackagePath(anchor, join(namespace, ".publish-state"), context);
    if (current !== root) complete = false;
  } catch (error) {
    failed = true;
    failure = error;
    complete = false;
  }
  try {
    await directory.close();
  } catch (close) {
    context.owner.capture(context.scope, {
      cause: failed
        ? new AggregateError([failure, close], "技能发布状态及关闭未确认", { cause: failure })
        : close,
      confirmClose: () => directory.close(),
    });
  }
  if (failure instanceof ToolReadFailure || failure instanceof SkillReadInterruption) throw failure;
  assertSkillRead(context);
  return { blocked, complete };
}
