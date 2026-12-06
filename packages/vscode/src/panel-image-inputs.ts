import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { extname } from "node:path";
import { IMAGE_BYTES, inputImageSchema } from "@codant/api/image-input-protocol";
import type { InputImage } from "@codant/api/image-input-protocol";

/** Explicit file-picker input; first native open/close ownership survives every late failure. */
export class PanelImageInputs {
  #file: FileHandle | undefined;
  #firstClose: Promise<void> | undefined;
  #work: Promise<InputImage> | undefined;
  #closing: Promise<void> | undefined;
  #closed = false;
  #failure: unknown;
  get failureCause(): unknown {
    return this.#failure;
  }
  read(path: string): Promise<InputImage> {
    if (this.#closed || this.#file !== undefined || this.#work !== undefined)
      return Promise.reject(new Error("原图片读取或文件关闭尚未结算。"));
    const work = this.#read(path);
    this.#work = work;
    void work.then(
      () => {
        if (this.#work === work) this.#work = undefined;
      },
      (cause) => {
        this.#failure = cause;
        if (this.#file === undefined && this.#work === work) this.#work = undefined;
      },
    );
    return work;
  }
  async #read(path: string): Promise<InputImage> {
    const declared = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
    };
    const extension = extname(path).toLowerCase();
    const mime = Object.entries(declared).find(([key]) => key === extension)?.[1];
    if (mime === undefined)
      throw new Error("请选择 png/jpeg/gif/webp 图片；原后端仍验证真实字节格式。");
    const before = await lstat(path, { bigint: true });
    if (this.#closed || !before.isFile() || before.size < 1n || before.size > BigInt(IMAGE_BYTES))
      throw new Error("所选图片不是5MiB内普通文件。");
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    this.#file = file;
    let cause: unknown;
    try {
      const info = await file.stat({ bigint: true });
      if (
        this.#closed ||
        !info.isFile() ||
        info.dev !== before.dev ||
        info.ino !== before.ino ||
        info.size !== before.size ||
        info.mtimeNs !== before.mtimeNs
      )
        throw new Error("原图片文件现场已变化。");
      const bytes = Buffer.alloc(Number(info.size));
      let offset = 0;
      while (offset < bytes.length) {
        if (this.#closed) throw new Error("原图片读取已停止；保留文件直到原关闭确认。");
        const part = await file.read(
          bytes,
          offset,
          Math.min(64 * 1024, bytes.length - offset),
          offset,
        );
        if (part.bytesRead < 1) throw new Error("原图片读取提前结束。");
        offset += part.bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (
        this.#closed ||
        after.size !== info.size ||
        after.mtimeNs !== info.mtimeNs ||
        after.dev !== info.dev ||
        after.ino !== info.ino
      )
        throw new Error("原图片读取期间文件现场变化。");
      const image = inputImageSchema.parse({
        mime,
        dataB64: bytes.toString("base64"),
        detail: "auto",
      });
      await this.#closeFile();
      return image;
    } catch (error) {
      cause = error;
      try {
        await this.#closeFile();
      } catch (closeFailure) {
        throw new AggregateError([cause, closeFailure], "原图片读取与关闭未确认。", { cause });
      }
      throw cause;
    }
  }
  #closeFile(): Promise<void> {
    const file = this.#file;
    if (file === undefined) return Promise.resolve();
    this.#firstClose ??= file.close().then(() => {
      if (this.#file === file) {
        this.#file = undefined;
        this.#firstClose = undefined;
      }
    });
    return this.#firstClose;
  }
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#closing = (async () => {
      const results = await Promise.allSettled([this.#work ?? Promise.resolve()]);
      await this.#closeFile();
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
    return this.#closing;
  }
}
