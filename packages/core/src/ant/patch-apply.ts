import { commitPatch } from "./patch-commit.js";
import type { PatchResult } from "./patch-commit.js";
import type { WriteToolContext } from "./edit-tools.js";
import { planPatch } from "./patch-plan.js";

export type { PatchResult } from "./patch-commit.js";

/** The shared planner and ordered commit preserve one original mutation basis. */
export async function applyPatch(patchText: string, ctx: WriteToolContext): Promise<PatchResult> {
  const planned = await planPatch(patchText, ctx);
  if (!planned.ok) return { ...planned, outcomes: [] };
  const result = await commitPatch(planned.plan, ctx);
  if (result.storageFailure !== undefined) throw result.storageFailure;
  return result;
}
