import { constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { Duplex } from "node:stream";
import { LinuxReadScope } from "./linux-read-scope.js";
import type {
  SandboxNativeContext,
  SandboxNativeControl,
  SandboxNativeLaunch,
} from "./native-launch.js";
import { openInstalledLinuxNetwork } from "./linux-network.js";
import { linuxInstalledHomePin } from "./linux-installed-home.js";
import { assertPinnedLinuxBwrap } from "./linux-bwrap-artifact.js";
import {
  LINUX_NETWORK_VERSION,
  LinuxInstallationOverlapError,
  LinuxNativeCloseError,
  OriginalNativeFd,
} from "./linux-network-artifact.js";

/** PATH discovers candidates only; this original inode is passed to native as FD5. */
export function inspectBwrapPath(
  path: string,
  workspaceRoot?: string,
  executionPaths: readonly string[] = [],
): string {
  const canonical = realpathSync.native(path);
  const inside = (root: string): boolean => {
    const part = relative(root, canonical);
    return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
  };
  const cwd = realpathSync.native(process.cwd());
  if (cwd !== "/" && inside(cwd)) {
    if (workspaceRoot === undefined)
      throw new Error("项目或当前目录内的 bubblewrap 不能作为可信安装");
    let workspace: string;
    try {
      workspace = realpathSync.native(workspaceRoot);
    } catch (cause) {
      // The original cwd rejection did not depend on resolving workspace.
      throw new Error("项目或当前目录内的 bubblewrap 不能作为可信安装", { cause });
    }
    if (inside(workspace)) throw new LinuxInstallationOverlapError("workspace", "bubblewrap");
    if (
      path !== canonical ||
      !linuxInstalledHomePin(cwd, canonical, "bubblewrap", workspace, executionPaths)
    )
      throw new LinuxInstallationOverlapError("process", "bubblewrap");
  } else if (workspaceRoot !== undefined && inside(realpathSync.native(workspaceRoot))) {
    throw new LinuxInstallationOverlapError("workspace", "bubblewrap");
  }
  for (let at = canonical; ; at = dirname(at)) {
    const entry = lstatSync(at);
    if ((entry.mode & 0o022) !== 0 || (entry.uid !== 0 && entry.uid !== process.getuid?.()))
      throw new Error("bubblewrap executable/ancestor is writable by an untrusted identity");
    if (at === canonical && (!entry.isFile() || entry.nlink !== 1 || (entry.mode & 0o111) === 0))
      throw new Error("bubblewrap is not a regular executable");
    if (dirname(at) === at) break;
  }
  const fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const original = new OriginalNativeFd(fd);
  let failure: unknown;
  try {
    const opened = fstatSync(fd);
    const current = lstatSync(canonical);
    if (opened.dev !== current.dev || opened.ino !== current.ino)
      throw new Error("bubblewrap 原文件身份已改变");
    assertPinnedLinuxBwrap(fd, process.arch);
  } catch (cause) {
    failure = cause;
  }
  try {
    original.close();
  } catch (cause) {
    throw original.error(failure === undefined ? [cause] : [failure, cause]);
  }
  if (failure !== undefined) throw failure;
  return canonical;
}

export function prepareLinuxNativeLaunch(
  context: SandboxNativeContext,
  bwrap: string,
  bwrapArgs: readonly string[],
  missing: readonly string[],
): SandboxNativeLaunch {
  if (context.readScope && !(context.readScope instanceof LinuxReadScope))
    throw new Error("Linux native读取范围来自其它平台");
  const readScope = context.readScope;
  const executionPaths = [
    context.cwd,
    ...(context.mode === "workspace-write" ? [...context.writableRoots, context.tempDir] : []),
  ];
  const canonical = inspectBwrapPath(bwrap, context.workspaceRoot, executionPaths);
  const artifact = openInstalledLinuxNetwork(context.workspaceRoot, executionPaths);
  let executable: OriginalNativeFd | undefined;
  let fd: number;
  try {
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    executable = new OriginalNativeFd(fd);
    const fact = fstatSync(fd);
    const pathFact = lstatSync(canonical);
    if (
      !fact.isFile() ||
      fact.dev !== pathFact.dev ||
      fact.ino !== pathFact.ino ||
      (fact.mode & 0o022) !== 0
    )
      throw new Error("Original bubblewrap executable changed");
    assertPinnedLinuxBwrap(fd, process.arch);
    if (context.readScope) {
      context.readScope.assertCurrent();
      const support = spawnSync("/proc/self/fd/3", ["--help"], {
        stdio: ["ignore", "pipe", "pipe", fd],
        env: { LANG: "C", LC_ALL: "C" },
        shell: false,
        windowsHide: true,
        timeout: Math.max(1, Math.min(1000, context.readScope.remainingMs)),
        maxBuffer: 65536,
      });
      context.readScope.assertCurrent();
      if (
        support.error ||
        support.status !== 0 ||
        !Buffer.isBuffer(support.stdout) ||
        !/(?:^|\n)\s+--ro-bind-fd\s+FD\s+DEST\b/u.test(support.stdout.toString("utf8"))
      )
        throw new Error("可信bubblewrap缺少原FD只读挂载能力；Git未执行，无宿主回退。", {
          cause: support.error,
        });
    }
  } catch (error) {
    const failures: unknown[] = [];
    try {
      executable?.close();
    } catch (cause) {
      failures.push(cause);
    }
    try {
      artifact.close();
    } catch (cause) {
      failures.push(cause);
    }
    if (failures.length)
      throw new LinuxNativeCloseError([error, ...failures], () => {
        artifact.close();
        executable?.close();
      });
    throw error;
  }
  return {
    file: "/proc/self/fd/4",
    args: [
      "--execution",
      context.executionId,
      "--network",
      context.network?.policy.mode ?? "off",
      "--proxy-port",
      String(context.network?.proxyPort ?? 0),
      "--bwrap",
      "/proc/self/fd/5",
      "--registry",
      join(context.dataDirectory, "sandbox", "state", "linux-mounts"),
      "--metadata-root",
      context.mode === "workspace-write" ? context.workspaceRoot : "-",
      ...missing.flatMap((path) => ["--missing", path]),
      "--",
      ...bwrapArgs,
    ],
    env: context.env,
    stdio: [
      context.stdin === undefined && context.gitReadInput === undefined ? "ignore" : "pipe",
      "pipe",
      "pipe",
      "pipe",
      artifact.fd,
      fd,
      ...(readScope?.fileDescriptors ?? []),
    ],
    output: "direct",
    closeArtifact() {
      const failures: unknown[] = [];
      try {
        artifact.close();
      } catch (cause) {
        failures.push(cause);
      }
      try {
        executable?.close();
      } catch (cause) {
        failures.push(cause);
      }
      if (failures.length)
        throw new AggregateError(failures, "Original Linux artifact close unconfirmed");
    },
    start(child, hooks): SandboxNativeControl {
      const stream = child.stdio[3];
      if (!(stream instanceof Duplex)) throw new Error("Original Linux control pipe unavailable");
      let bytes = Buffer.alloc(0),
        phase: "initial" | "authorizing" | "committed" | "spawned" | "exit" | "settled" = "initial";
      let stopped = false,
        closed = false,
        failure: Error | undefined;
      let close!: () => void;
      const closure = new Promise<void>((resolve) => {
        close = resolve;
      });
      const writes = new Set<Promise<void>>();
      let authorization: Promise<void> | undefined;
      const fail = (error: Error): void => {
        failure ??= error;
        hooks.fail(error);
      };
      const send = (text: string): void => {
        let done!: () => void;
        const pending = new Promise<void>((resolve) => {
          done = resolve;
        });
        writes.add(pending);
        try {
          stream.write(text, (error?: Error | null) => {
            if (error) fail(error);
            writes.delete(pending);
            done();
          });
        } catch (cause) {
          writes.delete(pending);
          done();
          fail(cause instanceof Error ? cause : new Error(String(cause)));
        }
      };
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        if (phase !== "initial" && phase !== "authorizing" && phase !== "settled")
          send(`STOP ${context.executionId}\n`);
        else if (phase === "initial" || phase === "authorizing") stream.end();
      };
      const timer = setTimeout(() => {
        fail(new Error("Linux native preparation exceeded five seconds"));
        stop();
      }, 5000);
      stream.on("error", fail);
      stream.once("close", () => {
        clearTimeout(timer);
        closed = true;
        close();
      });
      stream.on("data", (chunk: Buffer) => {
        if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > 1024) {
          fail(new Error("Linux control frame exceeded budget"));
          stop();
          return;
        }
        bytes = Buffer.concat([bytes, chunk]);
        for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10)) {
          const row = bytes.subarray(0, end + 1);
          bytes = bytes.subarray(end + 1);
          const line = row.toString("ascii");
          if (!Buffer.from(line, "ascii").equals(row)) {
            fail(new Error("Linux control frame is not ASCII"));
            stop();
            return;
          }
          if (
            line ===
              `READY codant-linux-network ${LINUX_NETWORK_VERSION} ${context.executionId}\n` &&
            phase === "initial"
          ) {
            phase = "authorizing";
            hooks.state("prepared");
            authorization = hooks.authorize().then(
              () => {
                if (stopped || closed) return;
                phase = "committed";
                clearTimeout(timer);
                send(`GO codant-linux-network ${LINUX_NETWORK_VERSION} ${context.executionId}\n`);
              },
              (cause: unknown) => {
                fail(cause instanceof Error ? cause : new Error(String(cause)));
                stop();
              },
            );
          } else if (line === `SPAWNED ${context.executionId}\n` && phase === "committed") {
            phase = "spawned";
            hooks.state("spawned");
          } else if (phase === "spawned" && line.startsWith(`EXIT ${context.executionId} `)) {
            const value = line.slice(context.executionId.length + 6, -1);
            if (!/^(0|[1-9][0-9]{0,3})$/u.test(value) || Number(value) > 4095) {
              fail(new Error("Linux target exit frame invalid"));
              stop();
              return;
            }
            phase = "exit";
            hooks.state("target-exit", Number(value));
          } else if (line === `SETTLED ${context.executionId}\n` && phase === "exit") {
            phase = "settled";
            stream.end();
          } else {
            fail(new Error("Linux control identity or phase mismatch"));
            stop();
            return;
          }
        }
      });
      return {
        requestStop: stop,
        async drain() {
          await closure;
          await authorization;
          await Promise.all([...writes]);
          this.assertTreeSettled();
        },
        assertTreeSettled() {
          // The reviewed helper creates neither synthetic paths nor the target before a full GO.
          if (closed && (phase === "initial" || phase === "authorizing") && writes.size === 0)
            return;
          if (!closed || phase !== "settled" || bytes.length || writes.size || failure)
            throw new Error("Original Linux namespace/control closure unconfirmed", {
              cause: failure,
            });
        },
      };
    },
  };
}
