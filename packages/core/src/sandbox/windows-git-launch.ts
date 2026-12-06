import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

import type { SandboxNativeContext, SandboxNativeLaunch } from "./native-launch.js";
import { WindowsGitReadScope } from "./windows-git-read-scope.js";
import { openInstalledWindowsGit } from "./windows-git-artifact.js";
import { prepareWindowsFramedLaunch } from "./win32-native.js";

export function prepareWindowsGitLaunch(context: SandboxNativeContext): SandboxNativeLaunch {
  const scope = context.readScope;
  if (
    !(scope instanceof WindowsGitReadScope) ||
    typeof context.command === "string" ||
    context.mode !== "read-only" ||
    context.network ||
    context.stdin !== undefined
  )
    throw new Error("Windows Git专用读取缺原范围或包含额外执行权限");
  scope.assertCurrent();
  const borrowed = scope.borrowedArtifact;
  const artifact = borrowed ?? openInstalledWindowsGit(context.workspaceRoot);
  try {
    if (borrowed !== undefined) {
      const actual = realpathSync.native(artifact.directory);
      for (const root of [context.workspaceRoot, process.cwd()]) {
        const rel = relative(realpathSync.native(root), actual);
        if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
          throw new Error("拒绝从项目或当前工作目录加载 Windows Git helper");
      }
    }
    const session = scope.invocationSession;
    if (session !== undefined)
      return session.launch(context, {
        file: artifact.binary,
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        assertCurrent: () => {
          artifact.assertCurrent();
          scope.assertCurrent();
        },
        close: () => {
          if (borrowed === undefined) artifact.close();
        },
      });
    const request = scope.request(context.command, context.cwd);
    const launch = prepareWindowsFramedLaunch(context, {
      file: artifact.binary,
      args: ["--broker"],
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      request,
      preparationMs: Math.max(1, scope.remainingMs),
      assertCurrent: () => {
        artifact.assertCurrent();
        scope.assertCurrent();
      },
      closeArtifact: () => {
        if (borrowed === undefined) artifact.close();
      },
      usage: (bytes) => scope.recordUsage(bytes),
      maximumPrepareBytes: 48 * 1024 * 1024,
    });
    return { ...launch, retainArtifactUntilClose: true };
  } catch (cause) {
    try {
      if (borrowed === undefined) artifact.close();
    } catch (closeCause) {
      throw new AggregateError([cause, closeCause], "Windows Git原产物准备/关闭未确认");
    }
    throw cause;
  }
}
