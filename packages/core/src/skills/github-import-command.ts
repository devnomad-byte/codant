import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export interface SkillGithubImporterHost {
  readonly runtime: "bun";
  readonly executable: string;
  readonly entry: "codant-cli-v1";
}
export interface SkillGithubImportCommand {
  readonly runtime: "node" | "bun";
  readonly argv: readonly string[];
}

/** No shell, model argv, runtime flags or executable paths can be supplied by a skill source. */
export function getSkillGithubImportCommand(
  host?: SkillGithubImporterHost,
): SkillGithubImportCommand | undefined {
  if (!isAbsolute(process.execPath)) return undefined;
  if (process.versions["bun"] !== undefined) {
    if (
      host?.runtime !== "bun" ||
      host.executable !== process.execPath ||
      host.entry !== "codant-cli-v1"
    )
      return undefined;
    return Object.freeze({
      runtime: "bun",
      argv: Object.freeze([process.execPath, "--codant-internal-skill-importer-v1"]),
    });
  }
  if (host !== undefined) return undefined;
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    !(
      (major === 22 && (minor > 22 || (minor === 22 && patch >= 1))) ||
      (major === 24 && minor >= 5)
    )
  )
    return undefined;
  return Object.freeze({
    runtime: "node",
    argv: Object.freeze([
      process.execPath,
      "--use-env-proxy",
      fileURLToPath(new URL("./github-importer-entry.js", import.meta.url)),
    ]),
  });
}
