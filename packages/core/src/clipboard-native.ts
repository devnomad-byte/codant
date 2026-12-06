import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { inspectClipboardArtifact } from "./clipboard-artifact.js";

export const CLIPBOARD_TEXT_BYTES = 16 * 1024 * 1024;
export type NativeClipboardStatus = "accepted" | "unavailable" | "occupied" | "write_failed";
const statuses: readonly string[] = ["accepted", "unavailable", "occupied", "write_failed"];
const IO_TIMEOUT = 10_000;
const CLOSE_TIMEOUT = 5_000;

export function validateClipboardText(text: string): void {
  if (text.length === 0) throw new Error("没有可复制的文本。");
  if (text.includes("\0") || /\p{Surrogate}/u.test(text))
    throw new Error("文本包含不完整 Unicode 或 NUL；请重新选择完整文本。");
  if (Buffer.byteLength(text, "utf8") > CLIPBOARD_TEXT_BYTES)
    throw new Error("复制内容超过16MiB；请选择较小文本范围，未截断或复制。");
}

interface Pending {
  id: number;
  written: boolean;
  status?: NativeClipboardStatus;
  resolve(status: NativeClipboardStatus): void;
  reject(error: Error): void;
  cleanup(): void;
}
interface Original {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  physicalClosed: boolean;
  stopping: boolean;
  failure?: Error;
  pending?: Pending | undefined;
}

/** One write-only native owner per host TUI, including the Linux clipboard lifetime. */
export class NativeClipboard {
  #original: Original | undefined;
  #nextId = 0;
  #disposed = false;
  #closing: Promise<void> | undefined;

  get hasActiveOwner(): boolean {
    return this.#original !== undefined;
  }

  #fail(original: Original, error: Error): void {
    original.failure ??= error;
    const pending = original.pending;
    original.pending = undefined;
    pending?.cleanup();
    pending?.reject(error);
  }

  #stop(original: Original): void {
    if (original.physicalClosed || original.stopping) return;
    original.stopping = true;
    try {
      if (original.child.pid !== undefined && !original.child.kill("SIGKILL"))
        original.failure ??= new Error("原剪贴板助手终止请求未确认。");
    } catch (cause) {
      original.failure = new Error("原剪贴板助手终止未确认。", { cause });
    }
  }

  #acquire(): Original {
    if (this.#original !== undefined) return this.#original;
    const { binary } = inspectClipboardArtifact();
    const child = spawn(binary, [], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let confirm!: () => void;
    const original: Original = {
      child,
      closed: new Promise<void>((resolve) => {
        confirm = resolve;
      }),
      physicalClosed: false,
      stopping: false,
    };
    this.#original = original;
    const failed = (): void => {
      this.#fail(original, new Error("原生复制结果未确认；助手通信失败。"));
      this.#stop(original);
    };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stderr.on("error", failed);
    child.once("close", () => {
      original.physicalClosed = true;
      this.#fail(original, new Error("原生复制结果未确认；助手已关闭。"));
      if (this.#original === original) this.#original = undefined;
      confirm();
    });
    let tail = Buffer.alloc(0),
      diagnosticBytes = 0;
    child.stderr.on("data", (chunk: Buffer) => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 4096) failed();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (original.failure !== undefined) return;
      if (tail.length + chunk.length > 256) {
        failed();
        return;
      }
      tail = Buffer.concat([tail, chunk]);
      const newline = tail.indexOf(10);
      if (newline < 0) return;
      const pending = original.pending;
      try {
        const value: unknown = JSON.parse(tail.subarray(0, newline).toString("utf8"));
        if (
          newline !== tail.length - 1 ||
          !pending ||
          pending.status !== undefined ||
          typeof value !== "object" ||
          value === null ||
          Array.isArray(value) ||
          Object.keys(value).length !== 2 ||
          !("id" in value) ||
          value.id !== pending.id ||
          !("status" in value) ||
          typeof value.status !== "string" ||
          !statuses.includes(value.status)
        )
          throw new Error("Invalid clipboard acknowledgement");
        pending.status = value.status as NativeClipboardStatus;
        tail = Buffer.alloc(0);
        this.#settle(original);
      } catch {
        failed();
      }
    });
    return original;
  }

  #settle(original: Original): void {
    const pending = original.pending;
    if (!pending?.written || pending.status === undefined) return;
    original.pending = undefined;
    pending.cleanup();
    pending.resolve(pending.status);
  }

  write(text: string, signal?: AbortSignal): Promise<NativeClipboardStatus> {
    try {
      validateClipboardText(text);
      signal?.throwIfAborted();
      if (this.#disposed) throw new Error("客户端已关闭，不能继续复制。");
      const original = this.#acquire();
      if (original.failure || original.stopping || original.pending)
        throw new Error("原复制仍在进行或关闭未确认；请等待原操作结束。");
      if (this.#nextId >= 0xffff_ffff) throw new Error("复制请求编号已用尽；请重启客户端。");
      const id = ++this.#nextId;
      return new Promise<NativeClipboardStatus>((resolve, reject) => {
        const cancel = (): void => {
          this.#fail(original, new Error("复制已取消；原生写入结果未确认。"));
          this.#stop(original);
        };
        const timer = setTimeout(() => {
          this.#fail(original, new Error("原生复制等待超时，结果未确认。"));
          this.#stop(original);
        }, IO_TIMEOUT);
        original.pending = {
          id,
          written: false,
          resolve,
          reject,
          cleanup: () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", cancel);
          },
        };
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) {
          cancel();
          return;
        }
        try {
          original.child.stdin.write(JSON.stringify({ id, text }) + "\n", "utf8", (cause) => {
            if (cause) {
              this.#fail(original, new Error("原生复制写入失败，结果未确认。", { cause }));
              this.#stop(original);
            } else if (original.pending?.id === id) {
              original.pending.written = true;
              this.#settle(original);
            }
          });
        } catch (cause) {
          this.#fail(original, new Error("原生复制写入失败，结果未确认。", { cause }));
          this.#stop(original);
        }
      });
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  async #wait(original: Original): Promise<boolean> {
    if (original.physicalClosed) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        original.closed.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  close(): Promise<void> {
    this.#disposed = true;
    if (this.#closing) return this.#closing;
    const closing = this.#closeOriginal();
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

  async #closeOriginal(): Promise<void> {
    const original = this.#original;
    if (!original) return;
    if (original.pending) {
      this.#fail(original, new Error("客户端关闭，原生复制结果未确认。"));
      this.#stop(original);
    } else if (!original.stopping) {
      try {
        original.child.stdin.end();
      } catch {
        this.#stop(original);
      }
    }
    if (await this.#wait(original)) return;
    this.#stop(original);
    if (await this.#wait(original)) return;
    // Retain the original child for another close confirmation. Never substitute a new child.
    throw new Error("原剪贴板助手尚未确认关闭；资源仍由此客户端持有。", {
      cause: original.failure,
    });
  }
}
