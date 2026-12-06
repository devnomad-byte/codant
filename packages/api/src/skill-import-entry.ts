import { runSkillGithubImporterEntry as runCoreSkillGithubImporterEntry } from "@codant/core/skills";
import type { SkillGithubImporterHost } from "@codant/core/skills";

/** The CLI owns this precise self entry; SDK/other Bun hosts do not gain it implicitly. */
export function cliSkillGithubImporterHost(): SkillGithubImporterHost | undefined {
  if (process.versions["bun"] === undefined) return undefined;
  return Object.freeze({ runtime: "bun", executable: process.execPath, entry: "codant-cli-v1" });
}

export async function runSkillGithubImporterEntry(): Promise<void> {
  await runCoreSkillGithubImporterEntry();
}
