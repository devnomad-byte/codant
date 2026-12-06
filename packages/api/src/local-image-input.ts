/** Local acquisition belongs to one client; browser image clients import no native capability. */
import { basename } from "node:path";
import {
  ClipboardImages,
  ImageFiles,
  imageCommandPath,
  readWorkspaceImage,
} from "@codant/core/ant";
import { ScreenInputs, type ScreenKind } from "@codant/core/screen-input";
import { inputImageSchema } from "./image-input-protocol.js";
import type { InputImage } from "./image-input-protocol.js";

export interface CapturedImage {
  readonly image: InputImage;
  readonly name: string;
  readonly sizeBytes: number;
}

/** Retains the original file/child owners after cancellation or an unconfirmed close. */
export class LocalImageInputs {
  readonly #files = new ImageFiles();
  readonly #clipboard = new ClipboardImages();
  readonly #screen = new ScreenInputs();
  readonly #scope = {};
  #closed = false;

  get hasActiveWork(): boolean {
    return this.#files.hasActiveWork || this.#clipboard.hasActiveWork || this.#screen.hasActiveWork;
  }

  async readFile(
    workspaceRoot: string,
    source: string,
    signal?: AbortSignal,
    detail: NonNullable<InputImage["detail"]> = "auto",
  ): Promise<CapturedImage> {
    this.#assertOpen();
    signal?.throwIfAborted();
    const path = imageCommandPath(source);
    const part = await readWorkspaceImage(this.#files, this.#scope, workspaceRoot, path, signal);
    const image = inputImageSchema.parse({ mime: part.mime, dataB64: part.dataB64, detail });
    return {
      image,
      name: basename(path),
      sizeBytes: Buffer.from(image.dataB64, "base64").length,
    };
  }

  async readClipboard(
    signal?: AbortSignal,
    detail: NonNullable<InputImage["detail"]> = "auto",
  ): Promise<CapturedImage | undefined> {
    this.#assertOpen();
    const bytes = await this.#clipboard.read(signal);
    if (bytes === undefined) return undefined;
    const image = inputImageSchema.parse({
      mime: "image/png",
      dataB64: Buffer.from(bytes).toString("base64"),
      detail,
    });
    return { image, name: "剪贴板截图", sizeBytes: bytes.byteLength };
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("原图片采集客户端已关闭；只能排空原资源。");
    this.#files.assertSettled(this.#scope);
  }

  async readScreen(
    kind: ScreenKind,
    signal?: AbortSignal,
    detail: NonNullable<InputImage["detail"]> = "auto",
  ): Promise<CapturedImage> {
    this.#assertOpen();
    const captured = await this.#screen.capture(kind, signal);
    const image = inputImageSchema.parse({
      mime: captured.mime,
      dataB64: captured.dataB64,
      detail,
    });
    return {
      image,
      name: captured.name,
      sizeBytes: Buffer.from(image.dataB64, "base64").length,
    };
  }

  screenTargets(kind: ScreenKind, signal?: AbortSignal): ReturnType<ScreenInputs["targets"]> {
    this.#assertOpen();
    return this.#screen.targets(kind, signal);
  }

  cancelScreen(): Promise<void> {
    return this.#screen.cancel();
  }

  async drain(): Promise<unknown[]> {
    this.#closed = true;
    const results = await Promise.allSettled([
      this.#files.drain(),
      this.#clipboard.drain(),
      this.#screen.drain(),
    ]);
    return results.flatMap((result) =>
      result.status === "fulfilled" ? result.value : [result.reason],
    );
  }
}
