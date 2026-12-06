import { realpathSync } from "node:fs";

import { filesystemPathKey } from "../platform.js";
import type { GitWorkspaceFacts } from "../context/git-context.js";
import { GitReadError } from "./git-read.js";
import { GitReadNoRepository } from "./git-read-error.js";
import { withGitRead } from "./git-read-operation.js";
import type { GitReadContext } from "./git-read.js";
import { parseGitStatus } from "./git-parsers.js";
import { sanitizeGitUrl } from "./git-url.js";
export { sanitizeGitUrl } from "./git-url.js";
import { gitPathAllowed, gitRepositoryRoot, gitWorkspacePath } from "./git-scope.js";

/** Fresh optional metadata uses the same original operation, authority and close capability. */
export async function collectGitInfo(
  context: GitReadContext,
  onUnavailable?: () => void,
): Promise<GitWorkspaceFacts | undefined> {
  try {
    context.signal?.throwIfAborted();
    context.assertCurrent();
    let logicalRoot = context.workspaceRoot;
    const originalRoot = filesystemPathKey(realpathSync.native(logicalRoot));
    const assertRoot = (): void => {
      context.assertCurrent();
      if (filesystemPathKey(realpathSync.native(logicalRoot)) !== originalRoot)
        throw new Error("Git当前上下文的原工作区已改变");
    };
    let statusFailed = false;
    const info = await withGitRead<GitWorkspaceFacts | undefined>(context, async (op) => {
      logicalRoot = op.boundary.logicalRoot;
      if (filesystemPathKey(op.boundary.realRoot) !== originalRoot)
        throw new Error("Git当前上下文的原工作区已改变");
      assertRoot();
      const result = await op.read({ kind: "status" });
      op.assertCurrent();
      assertRoot();
      if (result.exitCode !== 0) {
        statusFailed = true;
        return undefined;
      }
      const status = parseGitStatus(result.stdout);
      const repository = await gitRepositoryRoot(op);
      assertRoot();
      let dirtyCount = 0,
        omittedCount = 0;
      for (const file of status.files) {
        const path = gitWorkspacePath(op, repository, file.path);
        const original =
          file.originalPath === undefined
            ? undefined
            : gitWorkspacePath(op, repository, file.originalPath);
        const allowed = await gitPathAllowed(op, path);
        assertRoot();
        const originalAllowed =
          !allowed || original === undefined || (await gitPathAllowed(op, original));
        assertRoot();
        if (allowed && originalAllowed) dirtyCount++;
        else omittedCount++;
      }
      const remote = await op.read({ kind: "remote" });
      op.assertCurrent();
      assertRoot();
      const url =
        remote.exitCode === 0 && remote.stdout.endsWith("\n")
          ? sanitizeGitUrl(remote.stdout.slice(0, -1))
          : "";
      return {
        branch: status.branch,
        detached: status.detached,
        unborn: status.unborn,
        dirtyCount,
        omittedCount,
        remoteState: remote.exitCode !== 0 ? "unavailable" : url === "" ? "omitted" : "available",
        ...(url === "" ? {} : { repositoryUrl: url }),
      };
    });
    context.signal?.throwIfAborted();
    context.assertCurrent();
    if (statusFailed) onUnavailable?.();
    return info;
  } catch (error) {
    // Transfer an unknown original close before any late guard can replace its cause.
    if (
      !(error instanceof GitReadError) ||
      error.readFailure.kind === "unconfirmed" ||
      error.code === "cancelled" ||
      error.code === "arguments"
    )
      throw error;
    context.signal?.throwIfAborted();
    context.assertCurrent();
    // Only a confirmed Git metadata failure is optional; authority/storage failures propagate.
    if (!(error.code === "source" && error.readFailure.cause instanceof GitReadNoRepository))
      onUnavailable?.();
    return undefined;
  }
}
