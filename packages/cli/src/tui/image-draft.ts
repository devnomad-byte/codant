import type { Dispatch, SetStateAction } from "react";
import type { InputImage } from "@codant/api/image-input-protocol";
import { IMAGE_BYTES, IMAGE_COUNT } from "@codant/api/image-input-protocol";
import type { LocalImageInputs, CapturedImage } from "@codant/api/local-image-input";

/** References in this draft are local input, never a task or a published attachment. */
export type DraftImage = InputImage & {
  readonly label: string;
  readonly asciiLabel?: string;
  readonly name?: string;
  readonly sizeBytes?: number;
};
interface PastedPathDraft {
  current(): boolean;
  replaceText(): void;
}
const details = ["auto", "low", "high", "original"] as const;
const decodedSize = (image: DraftImage): number =>
  image.sizeBytes ??
  Math.floor(image.dataB64.length / 4) * 3 -
    (image.dataB64.endsWith("==") ? 2 : image.dataB64.endsWith("=") ? 1 : 0);

/** One original capture owner per Root, with atomic admission and a scene/draft fence. */
export class ImageDraft {
  #images: DraftImage[] = [];
  #epoch = 0;
  #closed = false;
  #detail: NonNullable<InputImage["detail"]> = "auto";
  readonly #captures = new Map<AbortController, Promise<void>>();
  #lastImageCapture: Promise<void> | undefined;
  readonly #screens = new Set<AbortController>();
  #closing: Promise<void> | undefined;
  constructor(
    private readonly local: LocalImageInputs,
    private readonly changed: () => void,
    private readonly report: (text: string) => void,
    private readonly ascii = false,
  ) {}

  get images(): DraftImage[] {
    return this.#images;
  }
  get generation(): number {
    return this.#epoch;
  }
  get capturing(): boolean {
    return this.#captures.size > 0;
  }
  readonly update: Dispatch<SetStateAction<DraftImage[]>> = (action) => {
    if (this.#closed) return;
    const next = typeof action === "function" ? action(this.#images) : action;
    if (
      next.length > IMAGE_COUNT ||
      next.reduce((sum, image) => sum + decodedSize(image), 0) > IMAGE_COUNT * IMAGE_BYTES
    )
      throw new Error("待发图片超过4张或20MiB；原稿保留。");
    this.#images = next;
    this.changed();
  };

  /** Recovery may release its original only after the editor has accepted the attachments. */
  installRecovered(images: DraftImage[]): void {
    if (this.#closed) throw new Error("图片输入正在关闭，原稿保留。");
    const previous = this.#images;
    try {
      this.update(images);
      if (this.#closed || this.#images !== images) throw new Error("图片恢复未确认，原稿保留。");
    } catch (error) {
      if (this.#images === images) this.#images = previous;
      throw error;
    }
  }

  reset(): void {
    this.#epoch += 1;
    this.#lastImageCapture = undefined;
    for (const controller of this.#captures.keys()) controller.abort(new Error("原图片草稿已改变"));
    this.#images = [];
    this.changed();
  }
  consume(images: readonly DraftImage[]): void {
    if (images.length === 0) return;
    this.update((current) => current.filter((image) => !images.includes(image)));
  }
  remove(index = this.#images.length): void {
    if (!Number.isSafeInteger(index) || index < 1 || index > this.#images.length) {
      this.report(
        this.ascii
          ? "Invalid image number. Use /image remove <INDEX> with a number starting at 1. Attachments kept."
          : "图片序号无效；使用 /image remove <1起的序号>，原稿保留。",
      );
      return;
    }
    this.update((current) => current.filter((_, offset) => offset !== index - 1));
  }
  command(raw: string, workspaceRoot: string): void {
    const value = raw.trim();
    if (/^paste(?:\s|$)/u.test(value)) {
      if (value === "paste") this.clipboard();
      else
        this.report(
          this.ascii
            ? "Usage: /image paste. Review or remove the clipboard image before sending."
            : "用法：/image paste（将剪贴板图片加入草稿，发送前可查看或移除）。",
        );
      return;
    }
    const remove = /^remove(?:\s+(\d+))?$/u.exec(value);
    if (remove) {
      this.remove(remove[1] === undefined ? undefined : Number(remove[1]));
      return;
    }
    const change = /^detail\s+(?:(\d+)\s+)?(auto|low|high|original)$/u.exec(value);
    if (change) {
      const detail = change[2] as NonNullable<InputImage["detail"]>;
      if (change[1] === undefined) {
        this.#detail = detail;
        this.report(
          this.ascii ? `New images will use detail=${detail}.` : "后续图片 detail=" + detail,
        );
        return;
      }
      const index = Number(change[1]);
      if (!Number.isSafeInteger(index) || index < 1 || index > this.#images.length) {
        this.report(
          this.ascii
            ? "Invalid image number. Select an attached image using a number starting at 1. Attachments kept."
            : "图片序号无效；原稿保留。",
        );
        return;
      }
      this.update((current) =>
        current.map((image, offset) => (offset === index - 1 ? { ...image, detail } : image)),
      );
      return;
    }
    const option = /^--detail\s+(\S+)\s+([\s\S]+)$/u.exec(value);
    const detail = option?.[1] ?? this.#detail;
    if (!value || !details.includes(detail as (typeof details)[number])) {
      this.report(
        this.ascii
          ? [
              "Usage: /image paste (Ctrl+V or Ctrl+Alt+V)",
              "/image [--detail auto|low|high|original] <WORKSPACE_IMAGE_PATH>",
              "/image remove [INDEX] | /image detail [INDEX] <auto|low|high|original>",
              "Indices start at 1. Without an index, remove drops the last image and detail applies to future images.",
            ].join("\n")
          : "用法：/image paste（Ctrl+V / Ctrl+Alt+V）· /image [--detail auto|low|high|original] <工作区图片路径> · /image remove [序号] · /image detail [序号] <档位>",
      );
      return;
    }
    const path = option?.[2] ?? value;
    this.#capture((signal) =>
      this.local.readFile(workspaceRoot, path, signal, detail as NonNullable<InputImage["detail"]>),
    );
  }
  clipboard(): void {
    const detail = this.#detail;
    this.#capture((signal) => this.local.readClipboard(signal, detail), {
      asciiLabel: "Clipboard image",
    });
  }
  pastedPath(workspaceRoot: string, path: string, paste: PastedPathDraft): void {
    const detail = this.#detail;
    this.#capture((signal) => this.local.readFile(workspaceRoot, path, signal, detail), { paste });
  }
  screenCommand(raw: string): void {
    if (this.#closed) return;
    const value = raw.trim();
    if (value === "cancel") {
      for (const controller of this.#screens) controller.abort(new Error("用户取消原截图。"));
      void this.local.cancelScreen().then(
        () => {
          if (!this.#closed) this.report("原截图采集已停止；已加入的草稿保留。");
        },
        (error: unknown) => {
          if (!this.#closed) this.report("截图关闭未确认：" + String(error));
        },
      );
      return;
    }
    const command = /^(capture|targets) (window|region|display)$/u.exec(value);
    if (command === null) {
      this.report(
        "用法：/screen capture window|region|display · /screen targets window|region|display · /screen cancel；截图仅加入草稿，不自动发送。",
      );
      return;
    }
    const kind = command[2] as Parameters<LocalImageInputs["readScreen"]>[0];
    if (command[1] === "capture") {
      const detail = this.#detail;
      this.#capture((signal) => this.local.readScreen(kind, signal, detail), { screen: true });
      return;
    }
    if (this.#captures.size >= IMAGE_COUNT) {
      this.report("已有4个图片采集操作；请先等待或取消截图。");
      return;
    }
    const epoch = this.#epoch,
      controller = new AbortController();
    this.#screens.add(controller);
    const operation = Promise.resolve().then(async () => {
      try {
        controller.signal.throwIfAborted();
        const result = await this.local.screenTargets(kind, controller.signal);
        if (this.#closed || epoch !== this.#epoch || controller.signal.aborted) return;
        this.report(
          result.targets.length === 0
            ? "没有可列出的目标；使用 /screen capture 在宿主系统选择器中选择。"
            : result.targets.map((target, index) => `${index + 1}. ${target.label}`).join("\n") +
                (result.truncated ? "\n更多目标请在系统选择器中查看。" : ""),
        );
      } catch (error) {
        if (!this.#closed && epoch === this.#epoch && !controller.signal.aborted)
          this.report("屏幕目标未读取：" + String(error));
      } finally {
        this.#captures.delete(controller);
        this.#screens.delete(controller);
        this.changed();
      }
    });
    this.#captures.set(controller, operation);
    this.changed();
  }
  #capture(
    read: (signal: AbortSignal) => Promise<CapturedImage | undefined>,
    {
      screen,
      paste,
      asciiLabel,
    }: { screen?: boolean; paste?: PastedPathDraft; asciiLabel?: string } = {},
  ): void {
    if (this.#closed) return;
    if (this.#captures.size >= IMAGE_COUNT || this.#images.length >= IMAGE_COUNT) {
      this.report(
        this.ascii
          ? `Up to ${IMAGE_COUNT} images per draft. Wait for pending captures or remove an image. Attachments kept.`
          : "单轮最多4张图片；请先移除一张，原稿保留。",
      );
      return;
    }
    const epoch = this.#epoch,
      controller = new AbortController();
    if (screen) this.#screens.add(controller);
    const current = () =>
      !this.#closed &&
      epoch === this.#epoch &&
      !controller.signal.aborted &&
      (paste === undefined || paste.current());
    const reading = Promise.resolve().then(() => {
      return current() ? read(controller.signal) : undefined;
    });
    // Reads can overlap, but numbered attachments follow the user's capture order.
    const operation = Promise.allSettled([this.#lastImageCapture, reading]).then(([, result]) => {
      try {
        if (!current()) return;
        if (result.status === "rejected") throw result.reason;
        const captured = result.value;
        if (captured === undefined) {
          this.report(
            this.ascii
              ? "No image found on the clipboard. Use /image <WORKSPACE_IMAGE_PATH> to attach a file."
              : "剪贴板没有可用图片；可使用 /image <路径>。",
          );
          return;
        }
        if (
          this.#images.length >= IMAGE_COUNT ||
          this.#images.reduce((sum, image) => sum + decodedSize(image), captured.sizeBytes) >
            IMAGE_COUNT * IMAGE_BYTES
        ) {
          this.report(
            this.ascii
              ? `Image not added. Draft limit: ${IMAGE_COUNT} images or ${(IMAGE_COUNT * IMAGE_BYTES) / (1024 * 1024)} MiB total. Attachments kept.`
              : "待发图片已达4张或20MiB；本次图片未加入，原稿保留。",
          );
          return;
        }
        const next = [
          ...this.#images,
          Object.freeze({
            ...captured.image,
            name: captured.name,
            sizeBytes: captured.sizeBytes,
            label: captured.name,
            ...(asciiLabel === undefined ? {} : { asciiLabel }),
          }),
        ];
        paste?.replaceText();
        this.update(next);
      } catch (error) {
        if (!current()) return;
        if (
          this.ascii &&
          error instanceof Error &&
          "asciiMessage" in error &&
          typeof error.asciiMessage === "string"
        ) {
          const draft = paste === undefined ? "" : " The pasted text remains in the draft.";
          this.report("Image not added. " + error.asciiMessage + draft);
        } else {
          const reason = error instanceof Error ? error.message : String(error);
          this.report(
            this.ascii
              ? "Image not added: " +
                  reason +
                  (paste === undefined ? "" : "\nThe pasted text remains in the draft.")
              : "图片未加入：" + reason,
          );
        }
      } finally {
        this.#captures.delete(controller);
        this.#screens.delete(controller);
        if (this.#lastImageCapture === operation) this.#lastImageCapture = undefined;
        this.changed();
      }
    });
    this.#lastImageCapture = operation;
    this.#captures.set(controller, operation);
    this.changed();
  }
  drain(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const closing = (async () => {
      this.#closed = true;
      this.#epoch += 1;
      for (const controller of this.#captures.keys())
        controller.abort(new Error("图片输入正在退出"));
      const captures = [...this.#captures.values()];
      let failures: unknown[];
      try {
        failures = await this.local.drain();
      } catch (error) {
        failures = [error];
      }
      const results = await Promise.allSettled(captures);
      const errors = [
        ...failures,
        ...results.flatMap((result) =>
          result.status === "rejected" ? [result.reason as unknown] : [],
        ),
      ];
      if (errors.length > 0 || this.local.hasActiveWork)
        throw new AggregateError(errors, "原图片采集关闭未确认，请保留原资源。");
    })();
    this.#closing = closing;
    void closing.catch(() => {
      if (this.#closing === closing) this.#closing = undefined;
    });
    return closing;
  }
}
