import { executeGitTool } from "./git-tools.js";
import { executeMemoryToolV2, isMemoryReadTool } from "./memory-tools.js";
import type { ProjectMemoryEvidence } from "../memory/project-evidence.js";
import type { MemorySummaryProvider } from "./scout.js";
import type { ToolResult } from "./tools.js";
import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import type { SandboxManager } from "../sandbox/manager.js";

/** Actual git and memory read dispatch, retaining the original tools and workspace. */
export async function executeWorkerReadOnly(
  name: string,
  args: string,
  deps: {
    workspaceRoot: string;
    sandbox?: (() => SandboxManager) | undefined;
    dataDirectory?: string | undefined;
    gitMetadataPolicy?: GitMetadataPolicy | undefined;
    signal?: AbortSignal | undefined;
    assertCurrent: () => void;
    memory: MemorySummaryProvider | undefined;
    memoryWorkspaceRoot?: string;
    projectMemoryEvidence?: ProjectMemoryEvidence | undefined;
  },
  onDispatch: () => void,
): Promise<ToolResult | undefined> {
  if (name === "git_status" || name === "git_diff" || name === "git_log" || name === "git_blame") {
    deps.assertCurrent();
    onDispatch();
    return executeGitTool(name, args, {
      workspaceRoot: deps.workspaceRoot,
      sandbox: deps.sandbox,
      dataDirectory: deps.dataDirectory,
      gitMetadataPolicy: deps.gitMetadataPolicy,
      signal: deps.signal,
      assertCurrent: deps.assertCurrent,
    });
  }
  if (isMemoryReadTool(name)) {
    if (deps.memory === undefined) return { output: "错误：记忆不可用", isError: true };
    onDispatch();
    const evidence = deps.projectMemoryEvidence;
    let observed = false;
    try {
      return {
        output: await executeMemoryToolV2(
          name,
          args,
          deps.memory,
          deps.memoryWorkspaceRoot ?? deps.workspaceRoot,
          evidence === undefined
            ? undefined
            : (current, used) => {
                observed = true;
                evidence.observe(current, used);
              },
        ),
      };
    } finally {
      if (!observed) evidence?.disqualify();
    }
  }
  return undefined;
}
