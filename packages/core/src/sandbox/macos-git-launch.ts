/** Trusted helper never creates children: Seatbelt is installed before its same-PID execve. */
import { Duplex } from "node:stream";
import { openInstalledMacosGit } from "./macos-git-artifact.js";
import { MacosReadScope } from "./macos-read-scope.js";
import type {
  SandboxNativeContext,
  SandboxNativeControl,
  SandboxNativeLaunch,
} from "./native-launch.js";

export function prepareMacosGitLaunch(context: SandboxNativeContext): SandboxNativeLaunch {
  const scope = context.readScope;
  if (
    !(scope instanceof MacosReadScope) ||
    typeof context.command === "string" ||
    context.mode !== "read-only" ||
    context.network ||
    context.stdin !== undefined
  )
    throw new Error("macOS Git专用读取缺原范围或包含不支持的执行权限");
  const args = scope.nativeArgs(context.executionId, context.command, context.cwd);
  const preparationMs = Math.max(1, Math.min(5000, scope.remainingMs));
  const artifact = openInstalledMacosGit(context.workspaceRoot);
  try {
    artifact.assertCurrent();
    scope.assertCurrent();
  } catch (cause) {
    try {
      artifact.close();
    } catch (closeCause) {
      throw new AggregateError([cause, closeCause], "macOS Git原产物准备/关闭失败");
    }
    throw cause;
  }
  return {
    file: artifact.binary,
    args,
    env: context.env,
    stdio: [context.gitReadInput === undefined ? "ignore" : "pipe", "pipe", "pipe", "pipe"],
    output: "direct",
    closeArtifact: () => artifact.close(),
    start(child, hooks): SandboxNativeControl {
      const stream = child.stdio[3];
      if (!(stream instanceof Duplex)) throw new Error("macOS Git缺原控制管道");
      let phase: "initial" | "authorizing" | "committed" | "exec" = "initial";
      let stopped = false,
        childClosed = false,
        streamClosed = false;
      let exitCode: number | null = null,
        reported = false;
      let tail = Buffer.alloc(0),
        received = 0;
      let authorization: Promise<void> | undefined;
      const writes = new Set<Promise<void>>();
      let confirmStream!: () => void, confirmChild!: () => void;
      const streamDone = new Promise<void>((resolve) => {
        confirmStream = resolve;
      });
      const childDone = new Promise<void>((resolve) => {
        confirmChild = resolve;
      });
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        // Only this trusted single process exists, before and after sandbox installation.
        try {
          if (!childClosed && child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        } catch (cause) {
          hooks.fail(new Error("原macOS Git停止请求失败", { cause }));
        }
      };
      const fail = (cause: unknown): void => {
        hooks.fail(cause instanceof Error ? cause : new Error(String(cause)));
        stop();
      };
      const timer = setTimeout(() => fail(new Error("macOS Git沙箱准备超时")), preparationMs);
      const reportTarget = (): void => {
        if (!childClosed || !streamClosed || reported) return;
        reported = true;
        // exit may precede the last control bytes. Only decide after both original closures.
        // EXEC is intent only. The helper's own failures are 125/126, never success.
        if (
          phase === "exec" &&
          tail.length === 0 &&
          exitCode !== null &&
          exitCode !== 125 &&
          exitCode !== 126
        ) {
          hooks.state("spawned");
          hooks.state("target-exit", exitCode);
        } else if (!stopped) fail(new Error("macOS Git未确认执行或执行器启动失败"));
      };
      child.once("exit", (code) => {
        clearTimeout(timer);
        exitCode = code;
      });
      child.once("close", () => {
        childClosed = true;
        clearTimeout(timer);
        reportTarget();
        confirmChild();
      });
      stream.once("close", () => {
        streamClosed = true;
        reportTarget();
        confirmStream();
      });
      stream.on("error", fail);
      stream.once("end", () => {
        if (!stopped && (phase !== "exec" || tail.length !== 0))
          fail(new Error("macOS Git控制协议提前结束"));
        stream.end();
      });
      stream.on("data", (chunk: Buffer) => {
        if (stopped) return;
        received += chunk.length;
        if (!Buffer.isBuffer(chunk) || received > 1024) {
          fail(new Error("macOS Git控制帧超限"));
          return;
        }
        tail = Buffer.concat([tail, chunk]);
        for (let end = tail.indexOf(10); end >= 0; end = tail.indexOf(10)) {
          const row = tail.subarray(0, end + 1);
          tail = tail.subarray(end + 1);
          const line = row.toString("ascii");
          if (!Buffer.from(line, "ascii").equals(row)) {
            fail(new Error("macOS Git控制帧不是ASCII"));
            return;
          }
          if (
            line === `READY codant-macos-git-read 1.0.0 ${context.executionId}\n` &&
            phase === "initial"
          ) {
            phase = "authorizing";
            hooks.state("prepared");
            authorization = Promise.resolve()
              .then(() => hooks.authorize())
              .then(() => {
                if (stopped || streamClosed || childClosed) return;
                scope.assertCurrent();
                phase = "committed";
                let done!: () => void;
                const pending = new Promise<void>((resolve) => {
                  done = resolve;
                });
                writes.add(pending);
                try {
                  stream.write(
                    `GO codant-macos-git-read 1.0.0 ${context.executionId}\n`,
                    (error?: Error | null) => {
                      writes.delete(pending);
                      done();
                      if (error) fail(error);
                    },
                  );
                } catch (cause) {
                  writes.delete(pending);
                  done();
                  throw cause;
                }
              })
              .catch(fail);
          } else if (
            line === `EXEC ${context.executionId}\n` &&
            phase === "committed" &&
            !stopped
          ) {
            phase = "exec";
            clearTimeout(timer);
          } else {
            fail(new Error("macOS Git控制身份或阶段不匹配"));
            return;
          }
        }
      });
      return {
        requestStop: stop,
        async drain() {
          await childDone;
          await streamDone;
          await authorization;
          await Promise.all([...writes]);
          this.assertTreeSettled();
        },
        assertTreeSettled() {
          // Protocol failure is still an execution failure; it does not invent descendants.
          if (!childClosed || !streamClosed || writes.size)
            throw new Error("macOS Git原进程/控制IO关闭未确认");
        },
      };
    },
  };
}
