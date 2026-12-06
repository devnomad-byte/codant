import type { HuntGit } from "./hunt-git.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntGitContextReader } from "./hunt-git-context-reader.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { GitConfigRoots, GitConfigParser } from "./hunt-git-inputs.js";
import type { GitSourceLayout } from "./hunt-snapshot-layout.js";
import type { GitWorktreeLayout } from "./hunt-git-context.js";

/** Repository setup reads only original common and enabled config.worktree core fields, without includes. */
export async function captureGitWorktreeSource(
  git: HuntGit,
  snapshot: HuntSnapshot,
  reader: HuntGitContextReader,
  source: GitSourceLayout,
  format: GitRepositoryFormat,
  roots: GitConfigRoots,
  parser: GitConfigParser,
): Promise<GitWorktreeLayout> {
  git.assertConfigSource(source);
  const commonRedirectsIgnored =
    source.proof.files.some((file) => file.purpose === "commondir") && !format.worktreeConfig;
  let bare = format.repositoryFormatVersion < 0 || commonRedirectsIgnored ? null : format.bare;
  let worktree =
    format.repositoryFormatVersion < 0 || commonRedirectsIgnored ? null : format.worktree;
  if (format.repositoryFormatVersion >= 0 && format.worktreeConfig) {
    const captured = await snapshot.captureGitConfig(git, source, {
      worktree: roots,
    });
    const rows = await git.parseCapturedConfig(source, captured, parser);
    for (const row of rows) {
      git.assertConfigSource(source);
      if (row.key === "core.bare") {
        const value = await reader.scalar(row.rawValue, "bool", parser);
        if (
          value === null ||
          (!value.equals(Buffer.from("true")) && !value.equals(Buffer.from("false")))
        )
          throw new Error("原worktree core.bare typed事实无效");
        bare = value.equals(Buffer.from("true"));
      } else if (row.key === "core.worktree") {
        if (row.rawValue === null || !Buffer.from(row.value ?? "").equals(row.rawValue))
          throw new Error("原worktree core.worktree不能无损表达为宿主路径");
        worktree = row.value;
      }
    }
  }
  await snapshot.verifyGitConfigs(git, source);
  return snapshot.prepareGitWorktreeLayout(git, source, bare, worktree);
}
