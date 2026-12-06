import type { IdeBridge, IdeBridgeClosing } from "@codant/api/ide-bridge";

import { writeCliMessage } from "./terminal-output.js";

/** Keep the original close capability and signal handlers throughout an unknown close. */
async function waitForIdeClose(closing: IdeBridgeClosing, firstFailure?: Error): Promise<void> {
  try {
    await Promise.race([closing.closed, closing.closeRequested]);
    let result = await closing.close();
    let notified = false;
    while (result.state === "unknown") {
      firstFailure ??= result.error;
      if (!notified) {
        notified = true;
        try {
          await writeCliMessage(
            process.stderr,
            "IDE 桥正在关闭，原连接或写入尚未确认结束；继续等待，未重启桥。\n",
          );
        } catch (error) {
          firstFailure ??=
            error instanceof Error
              ? error
              : new Error("IDE bridge output failed", { cause: error });
        }
      }
      // This same bounded confirmation has a ref'd timer; a pending Promise alone cannot keep Node alive.
      result = await result.confirmClose();
    }
    await closing.closed;
  } catch (error) {
    firstFailure ??=
      error instanceof Error ? error : new Error("IDE bridge close failed", { cause: error });
  }
  if (firstFailure !== undefined) throw firstFailure;
}

export async function runIdeServe(port?: number): Promise<void> {
  const { ensureDaemon } = await import("./daemon-spawn.js");
  const { startIdeBridge, IdeBridgeStartupError } = await import("@codant/api/ide-bridge");
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const startup = await ensureDaemon({ signal: controller.signal }).catch((error: unknown) => {
      if (controller.signal.aborted && error === controller.signal.reason) return;
      throw error;
    });
    if (startup === "failed") {
      throw new Error("IDE 桥：后台启动尚未确认，可稍后运行 codant ping 查看状态");
    }
    if (controller.signal.aborted) return;
    let bridge: IdeBridge;
    try {
      bridge = await startIdeBridge({
        ...(port === undefined ? {} : { port }),
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof IdeBridgeStartupError) {
        process.exitCode = 1;
        try {
          await writeCliMessage(process.stderr, "IDE 桥启动失败，正在等待原资源关闭。\n");
        } catch {
          /* The original startup failure already owns this command's cause. */
        }
        await waitForIdeClose(error.closing, error);
      }
      throw error;
    }
    if (!controller.signal.aborted) {
      try {
        await writeCliMessage(
          process.stdout,
          `IDE 桥已启动：ws://127.0.0.1:${bridge.port}（发现 ${bridge.discoveryPath}；Ctrl+C 停止）\n`,
          controller,
        );
      } catch (error) {
        controller.abort();
        await waitForIdeClose(
          bridge,
          error instanceof Error ? error : new Error("IDE bridge output failed", { cause: error }),
        );
      }
    }
    await waitForIdeClose(bridge);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
