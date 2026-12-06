import { spawn } from "node:child_process";
import { inspectDesktopArtifact } from "./artifact.js";
import { DesktopNativeChannel } from "./native-channel.js";

/** One original helper per product owner. Unknown closure cannot be covered by a replacement. */
export class DesktopNativeHost {
  #original: DesktopNativeChannel | undefined;
  #closing: Promise<void> | undefined;
  #disposed = false;

  get hasOwner(): boolean {
    return this.#original !== undefined;
  }

  acquire(): DesktopNativeChannel {
    if (this.#disposed) throw new Error("原宿主访问入口已关闭。");
    if (this.#closing !== undefined) throw new Error("原宿主助手仍在关闭，不能新开访问。");
    if (this.#original !== undefined) return this.#original;
    let binary: string;
    try {
      ({ binary } = inspectDesktopArtifact());
    } catch (cause) {
      throw new Error(
        "宿主屏幕助手尚未就绪；请构建或重新安装原生助手，也可手动截图后使用 /image <路径>。",
        { cause },
      );
    }
    const child = spawn(binary, [], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const wayland =
      process.platform === "linux" &&
      (process.env.WAYLAND_DISPLAY !== undefined || process.env.XDG_SESSION_TYPE === "wayland");
    this.#original = new DesktopNativeChannel(child, wayland);
    return this.#original;
  }

  stop(): void {
    this.#original?.stop();
  }

  retainPendingClipboardClose(): boolean {
    return this.#original?.retainPendingClipboardClose() ?? false;
  }

  limitCloseWait(): void {
    this.#original?.limitCloseWait();
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const original = this.#original;
    if (original === undefined) return Promise.resolve();
    original.stop();
    const closing = original.drain().then(() => {
      original.assertSettled();
      if (this.#original === original) this.#original = undefined;
    });
    this.#closing = closing;
    void closing.then(
      () => {
        this.#closing = undefined;
      },
      () => {
        this.#closing = undefined;
      },
    );
    return closing;
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    return this.close();
  }
}
