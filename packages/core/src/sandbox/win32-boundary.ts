/**
 * 目录边界检查（DDD16 T6）：deepseek-harness
 * sandbox-windows-acl/path-boundary.ts 复刻。
 * Windows ACL workspace 与私有 temp capability 的规范边界。
 */
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

/** root 与 candidate 是否为同一规范目录或包含它。 */
function containsDirectory(root: string, candidate: string): boolean {
  const relation = relative(realpathSync.native(root), realpathSync.native(candidate));
  return (
    relation === "" ||
    (!isAbsolute(relation) && relation !== ".." && !relation.startsWith(`..${sep}`))
  );
}

/**
 * 拒绝位于 workspace 内部的 temp 父目录：其下创建的每个子目录都会
 * 继承常驻 workspace capability。
 */
export function assertTempRootOutsideWorkspace(workspaceRoot: string, tempRoot: string): void {
  if (containsDirectory(workspaceRoot, tempRoot)) {
    throw new Error(
      `Windows ACL temp root must be outside the workspace: workspace=${workspaceRoot}; temp=${tempRoot}`,
    );
  }
}

/**
 * 拒绝实际私有 temp 目录与任何可写目录的重叠：任一继承方向都会
 * 合并两种 capability。
 */
export function assertPrivateTempDisjoint(writableDirs: readonly string[], tempDir: string): void {
  for (const writableDir of writableDirs) {
    if (containsDirectory(writableDir, tempDir) || containsDirectory(tempDir, writableDir)) {
      throw new Error(
        `AclSandbox private temp directory must be disjoint from writable directories: writable=${writableDir}; temp=${tempDir}`,
      );
    }
  }
}
