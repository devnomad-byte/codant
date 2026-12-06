import { randomUUID } from "node:crypto";
import type { DesktopTarget } from "./grant-schema.js";
import { DesktopNativeHost } from "./native-host.js";

export type ScreenKind = Extract<DesktopTarget["kind"], "window" | "region" | "display">;
export interface ScreenImage {
  readonly mime: "image/png";
  readonly dataB64: string;
  readonly width: number;
  readonly height: number;
  readonly name: string;
}

const reasons = {
  cancelled: "已取消截图选择。",
  denied: "系统拒绝屏幕访问；可手动截图后使用 /image <路径>。",
  unavailable: "当前宿主没有可用屏幕采集；可手动截图后使用 /image <路径>。",
  unsupported: "当前系统不支持此采集方式；可手动截图后使用 /image <路径>。",
  invalidTarget: "原截图目标已改变，请重新选择。",
  busy: "原屏幕资源仍在使用或关闭中。",
  expired: "原截图许可已过期，请重新选择。",
  tooLarge: "截图超过图片预算，请选择更小窗口或区域。",
} as const;

/** User-selected attachment acquisition; this owner can never issue a model grant. */
export class ScreenInputs {
  readonly #host = new DesktopNativeHost();
  #pending: Promise<unknown> | undefined;
  #controller: AbortController | undefined;
  #closed = false;

  get hasActiveWork(): boolean {
    return this.#pending !== undefined || this.#host.hasOwner;
  }

  targets(
    kind: ScreenKind,
    signal?: AbortSignal,
  ): Promise<{
    targets: DesktopTarget[];
    truncated: boolean;
  }> {
    return this.#run(signal, async (originalSignal) => {
      const channel = this.#host.acquire();
      const reply = await channel.control({ kind: "targets", targetKind: kind }, originalSignal);
      if (reply.kind === "rejected") throw new Error(reasons[reply.reason]);
      if (reply.kind !== "targets") throw new Error("原屏幕目标回执不匹配。");
      return { targets: reply.targets, truncated: reply.truncated };
    });
  }

  capture(kind: ScreenKind, signal?: AbortSignal): Promise<ScreenImage> {
    return this.#run(signal, async (originalSignal) => {
      const channel = this.#host.acquire();
      const selected = await channel.control(
        { kind: "select", targetKind: kind, purpose: "attachment" },
        originalSignal,
      );
      if (selected.kind === "rejected") throw new Error(reasons[selected.reason]);
      if (selected.kind !== "selected") throw new Error("原截图选择回执不匹配。");
      originalSignal.throwIfAborted();
      const reply = await channel.action(
        {
          actionId: randomUUID(),
          grantId: selected.selectionId,
          targetRevision: selected.target.revision,
          action: { kind: "capture", targetId: selected.target.id },
        },
        {
          signal: originalSignal,
          dispatch: (send) => {
            originalSignal.throwIfAborted();
            if (this.#closed) throw new Error("原图片采集入口已关闭。");
            send();
          },
          // User attachments have no model-action ticket or task audit to settle.
          onOutcome: () => {},
        },
      );
      if (reply.outcome === "rejected") throw new Error(reasons[reply.reason]);
      if (reply.outcome === "unknown") throw new Error("原截图结果未确认；不会发送迟到图片。");
      if (reply.payload.kind !== "image") throw new Error("原截图没有返回图片。");
      const { mime, dataB64, width, height } = reply.payload;
      return { mime, dataB64, width, height, name: `截图 · ${selected.target.label}` };
    });
  }

  #run<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("原图片采集入口已关闭。"));
    if (this.#pending !== undefined || this.#host.hasOwner)
      return Promise.reject(new Error("原屏幕资源在途或关闭未确认；请先 /screen cancel。"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const controller = new AbortController();
    this.#controller = controller;
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const pending = (async () => {
      // Register the owner before acquiring the helper, including synchronous launch failure.
      await Promise.resolve();
      try {
        let result: T;
        try {
          controller.signal.throwIfAborted();
          result = await run(controller.signal);
        } catch (error) {
          try {
            await this.#host.close();
          } catch (closeError) {
            throw new AggregateError([error, closeError], "原屏幕资源关闭未确认；图片未交付。");
          }
          throw error;
        }
        await this.#host.close();
        controller.signal.throwIfAborted();
        if (this.#closed) throw new Error("原图片采集入口已关闭。");
        return result;
      } finally {
        signal?.removeEventListener("abort", abort);
        this.#controller = undefined;
        this.#pending = undefined;
      }
    })();
    this.#pending = pending;
    return pending;
  }

  /** Cancel only this original capture; successful physical closure allows a new user selection. */
  async cancel(): Promise<void> {
    this.#controller?.abort(new Error("用户取消原截图。"));
    const pending = this.#pending;
    this.#host.stop();
    const [closure] = await Promise.allSettled([this.#host.close(), pending]);
    if (closure.status === "rejected") throw closure.reason;
    if (this.#host.hasOwner) throw new Error("原屏幕资源关闭未确认。");
  }

  async drain(): Promise<unknown[]> {
    this.#closed = true;
    try {
      await this.cancel();
      return [];
    } catch (error) {
      return [error];
    }
  }
}
