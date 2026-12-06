/**
 * Windows ACL runner 独立入口（DDD16 T8a）。
 * 编译为 dist/sandbox/win32-runner-entry.js，由 executeSandboxed 以
 * [node, 本入口, --workspace, …, --, <cmd…>] 生成。运行环境重写
 * （TMP/TEMP）必须发生在独立进程内，故 runner 必须是单独进程而非
 * daemon 内嵌调用。退出码镜像子进程；一切 runner 失败退出 127 并带
 * `codant-sandbox-run:` 签名。
 */
import { runWin32Runner, runnerFailureExit } from "./win32-runner.js";

void runWin32Runner(process.argv.slice(2)).then(
  (exitCode) => {
    // 退出码镜像全程 32 位保真（GetExitCodeProcess uint32 → exitCode）。
    process.exitCode = exitCode;
  },
  (error: unknown) => {
    process.exitCode = runnerFailureExit(error);
  },
);
