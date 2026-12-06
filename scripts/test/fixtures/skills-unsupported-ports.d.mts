import type { DaemonHook } from "../../../packages/cli/src/tui/daemon-types.js";
/** The callback must preserve the caller's original forbidden-call registry. */
export declare function createUnsupportedSkillsPorts(
  deny: (label: string) => never,
): Pick<DaemonHook, "skills" | "submitSkill"> & { readonly resetSkills: () => void };
