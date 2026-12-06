/** ES supervisor remains outside Seatbelt; the original target and every child inherit it. */
import { lstatSync } from "node:fs";
import { Duplex } from "node:stream";
import { macosTreeDirectory, openInstalledMacosTree } from "./macos-tree-artifact.js";
import type { SandboxNativeContext, SandboxNativeLaunch } from "./native-launch.js";
import { MACOS_PATH_TO_SEATBELT_EXECUTABLE } from "./macos-sandbox.js";

/** Only an absent directory keeps the legacy Seatbelt capability. A broken install is an error. */
export function hasMacosTreeInstallation(): boolean {
  try {
    lstatSync(macosTreeDirectory());
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

export function prepareMacosTreeLaunch(
  context: SandboxNativeContext,
  seatbeltArgs: readonly string[],
): SandboxNativeLaunch {
  if (context.readScope || seatbeltArgs[0] !== "-p" || !seatbeltArgs[1])
    throw new Error("macOS增强回收必须沿原通用Seatbelt执行，不能替换读取域");
  const artifact = openInstalledMacosTree(context.workspaceRoot);
  return {
    file: artifact.binary,
    args: [
      "--execution",
      context.executionId,
      "--",
      MACOS_PATH_TO_SEATBELT_EXECUTABLE,
      ...seatbeltArgs,
    ],
    env: context.env,
    stdio: [context.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe", "pipe"],
    output: "direct",
    closeArtifact: () => artifact.close(),
    start(child, hooks) {
      const stream = child.stdio[3];
      if (!(stream instanceof Duplex)) throw new Error("macOS增强回收缺原控制管道");
      let phase:
        "initial" | "authorizing" | "committed" | "spawned" | "exit" | "no-target" | "settled" =
        "initial";
      let stopped = false,
        childClosed = false,
        streamClosed = false,
        protocolFailed = false;
      let helperExit: number | null = null;
      let tail = Buffer.alloc(0),
        received = 0;
      let authorization: Promise<void> | undefined;
      const writes = new Set<Promise<void>>();
      let confirmChild!: () => void, confirmStream!: () => void;
      const childDone = new Promise<void>((resolve) => {
        confirmChild = resolve;
      });
      const streamDone = new Promise<void>((resolve) => {
        confirmStream = resolve;
      });
      const fail = (cause: unknown): void => {
        protocolFailed = true;
        hooks.fail(cause instanceof Error ? cause : new Error(String(cause)));
      };
      const send = (row: string): void => {
        let done!: () => void;
        const pending = new Promise<void>((resolve) => {
          done = resolve;
        });
        writes.add(pending);
        try {
          stream.write(row, (error?: Error | null) => {
            writes.delete(pending);
            done();
            if (error) fail(error);
          });
        } catch (cause) {
          writes.delete(pending);
          done();
          fail(cause);
        }
      };
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        if (phase === "committed" || phase === "spawned" || phase === "exit")
          send(`STOP ${context.executionId}\n`);
        else stream.end();
      };
      const timer = setTimeout(() => {
        fail(new Error("macOS增强回收准备超时；尚未确认目标派发"));
        stop();
      }, 5000);
      child.once("close", (code) => {
        childClosed = true;
        helperExit = code;
        clearTimeout(timer);
        confirmChild();
      });
      stream.once("close", () => {
        streamClosed = true;
        clearTimeout(timer);
        confirmStream();
      });
      stream.on("error", fail);
      stream.on("data", (chunk: Buffer) => {
        if (!Buffer.isBuffer(chunk) || received + chunk.length > 4096) {
          fail(new Error("macOS增强回收控制消息超过预算"));
          stop();
          return;
        }
        received += chunk.length;
        tail = Buffer.concat([tail, chunk]);
        for (let end = tail.indexOf(10); end >= 0; end = tail.indexOf(10)) {
          const row = tail.subarray(0, end + 1);
          tail = tail.subarray(end + 1);
          if (row.some((byte) => byte !== 10 && (byte < 32 || byte > 126))) {
            fail(new Error("macOS增强回收控制消息不是ASCII"));
            stop();
            return;
          }
          const line = row.toString("ascii");
          const id = context.executionId;
          if (phase === "initial" && line === `READY codant-macos-tree 1.0.0 ${id}\n`) {
            phase = "authorizing";
            hooks.state("prepared");
            authorization = hooks.authorize().then(
              () => {
                if (stopped || streamClosed || childClosed) return;
                phase = "committed";
                clearTimeout(timer);
                send(`GO codant-macos-tree 1.0.0 ${id}\n`);
              },
              (cause: unknown) => {
                fail(cause);
                stop();
              },
            );
          } else if (phase === "initial" && line.startsWith(`UNAVAILABLE ${id} `)) {
            hooks.fail(
              new Error(
                `macOS增强回收不可用：${line.slice(id.length + 13).trim()}；需要macOS 27、有效ES签名及系统接口。`,
              ),
            );
            stop();
          } else if (phase === "committed" && line === `NO_TARGET ${id}\n`) {
            phase = "no-target";
            hooks.fail(new Error("macOS增强助手未能创建目标，未重派"));
            stream.end();
          } else if (phase === "committed" && line === `SPAWNED ${id}\n`) {
            phase = "spawned";
            hooks.state("spawned");
          } else if (phase === "spawned" && line.startsWith(`EXIT ${id} `)) {
            const value = line.slice(id.length + 6, -1);
            if (!/^(0|[1-9][0-9]{0,3})$/u.test(value) || Number(value) > 4095) {
              fail(new Error("macOS目标退出状态无效"));
              stop();
              return;
            }
            phase = "exit";
            hooks.state("target-exit", Number(value));
          } else if (phase === "exit" && line === `SETTLED ${id}\n`) {
            phase = "settled";
            stream.end();
          } else if (
            (phase === "spawned" || phase === "exit") &&
            line.startsWith(`UNKNOWN ${id}`)
          ) {
            fail(new Error("macOS原后代身份或事件关闭未确认，保留本执行"));
            stop();
          } else {
            fail(new Error("macOS增强回收控制身份或阶段不匹配"));
            stop();
            return;
          }
        }
      });
      return {
        requestStop: stop,
        async drain() {
          await Promise.all([childDone, streamDone]);
          await authorization;
          await Promise.all([...writes]);
          this.assertTreeSettled();
        },
        assertTreeSettled() {
          if (!childClosed || !streamClosed || writes.size !== 0)
            throw new Error("macOS原helper与控制流尚未关闭");
          // This reviewed helper cannot create a target until the full GO is accepted.
          if (phase === "initial" || phase === "authorizing") return;
          if (
            tail.length ||
            protocolFailed ||
            !(
              (phase === "settled" && helperExit === 0) ||
              (phase === "no-target" && helperExit === 125)
            )
          )
            throw new Error("macOS原子树缺少有效完整关闭证据");
        },
      };
    },
  };
}
