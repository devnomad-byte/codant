import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { win32 } from "node:path";

import { MAX_IMAGE_B64_CHARS, MAX_IMAGE_BYTES } from "../model/image.js";
import { detectImageMime, validateImage } from "../model/image-validation.js";
import { resolveWindowsPowerShell } from "../windows-powershell.js";

const CAPTURE_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5_000;
const WINDOWS_PNG = [
  "$ErrorActionPreference='Stop';",
  "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;",
  "$image=[System.Windows.Forms.Clipboard]::GetImage(); if($null -eq $image){exit 3};",
  "$memory=[System.IO.MemoryStream]::new();",
  "try { $image.Save($memory,[System.Drawing.Imaging.ImageFormat]::Png);",
  "if($memory.Length -gt 5242880){throw 'Clipboard PNG exceeds 5MiB'};",
  "[Console]::Out.Write([Convert]::ToBase64String($memory.ToArray())); }",
  "finally { $memory.Dispose(); $image.Dispose(); }",
].join(" ");

type ClipboardFailureKind =
  | "busy"
  | "missing_tool"
  | "unsupported"
  | "cancelled"
  | "timeout"
  | "invalid"
  | "failed"
  | "unconfirmed";

export class ClipboardImageFailure extends Error {
  constructor(
    readonly kind: ClipboardFailureKind,
    message: string,
    readonly clipboardImages: ClipboardImages,
    cause?: unknown,
    readonly confirmClose?: () => Promise<void>,
  ) {
    super(message, { cause });
    this.name = "ClipboardImageFailure";
  }
}

interface ClipboardCapture {
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  readonly stop: (failure: ClipboardImageFailure) => void;
  physicalClosed: boolean;
  failure?: ClipboardImageFailure;
}

/** One original child per client owner; no temp image, shell interpolation or file cleanup. */
export class ClipboardImages {
  #active: ClipboardCapture | undefined;
  #reading: Promise<Uint8Array | undefined> | undefined;
  #draining: Promise<unknown[]> | undefined;

  get hasActiveWork(): boolean {
    return this.#active !== undefined || this.#reading !== undefined;
  }

  read(signal?: AbortSignal): Promise<Uint8Array | undefined> {
    if (this.hasActiveWork || this.#draining !== undefined) {
      const original = this.#active;
      return Promise.reject(
        new ClipboardImageFailure(
          original?.failure === undefined ? "busy" : "unconfirmed",
          "原剪贴板采集仍在进行或未确认关闭；请等待，或使用/image。",
          this,
          original?.failure,
          original === undefined ? undefined : () => original.closed,
        ),
      );
    }
    const reading = Promise.resolve().then(() => this.#capture(signal));
    this.#reading = reading;
    const clear = (): void => {
      if (this.#reading === reading) this.#reading = undefined;
    };
    void reading.then(clear, clear);
    return reading;
  }

  async #waitClosed(capture: ClipboardCapture): Promise<boolean> {
    if (capture.physicalClosed) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        capture.closed.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #capture(signal?: AbortSignal): Promise<Uint8Array | undefined> {
    signal?.throwIfAborted();
    if (this.#draining !== undefined)
      throw new ClipboardImageFailure("cancelled", "客户端已停止原剪贴板采集。", this);
    let command: string,
      args: string[],
      cwd: string | undefined,
      env: NodeJS.ProcessEnv | undefined,
      base64 = false;
    if (process.platform === "win32") {
      const program = await resolveWindowsPowerShell().catch((cause: unknown) => {
        throw new ClipboardImageFailure(
          "missing_tool",
          "无法确认系统PowerShell；请使用/image。",
          this,
          cause,
        );
      });
      command = program.executable;
      cwd = program.systemRoot;
      env = {
        SystemRoot: program.systemRoot,
        WINDIR: program.systemRoot,
        PATH: win32.join(program.systemRoot, "System32"),
        PSModulePath: win32.join(win32.dirname(program.executable), "Modules"),
      };
      for (const name of ["TEMP", "TMP"]) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
      args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_PNG];
      base64 = true;
    } else if (process.platform === "darwin") {
      command = "pngpaste";
      args = ["-"];
    } else if (process.platform === "linux") {
      command = process.env.WAYLAND_DISPLAY ? "wl-paste" : "xclip";
      args =
        command === "wl-paste"
          ? ["--no-newline", "--type", "image/png"]
          : ["-selection", "clipboard", "-target", "image/png", "-out"];
    } else
      throw new ClipboardImageFailure(
        "unsupported",
        "此平台剪贴板图片不可用；请使用/image。",
        this,
      );
    signal?.throwIfAborted();
    if (this.#draining !== undefined)
      throw new ClipboardImageFailure("cancelled", "客户端已停止原剪贴板采集。", this);
    const stdout = Buffer.alloc(base64 ? MAX_IMAGE_B64_CHARS : MAX_IMAGE_BYTES);
    const stderr = Buffer.alloc(4096);
    let used = 0,
      errorUsed = 0,
      code: number | null = null,
      exitSignal: string | null = null;
    let resolveClose!: () => void, resolveStopped!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(cwd === undefined ? {} : { cwd, env }),
    });
    let killRequested = false;
    const capture: ClipboardCapture = {
      child,
      closed,
      physicalClosed: false,
      stop: (failure) => {
        capture.failure ??= failure;
        resolveStopped();
        if (killRequested || capture.physicalClosed || child.pid === undefined) return;
        killRequested = true;
        try {
          if (!child.kill()) throw new Error("原剪贴板子进程终止请求未确认。");
        } catch (cause) {
          capture.failure = new ClipboardImageFailure(
            "unconfirmed",
            "原剪贴板采集终止未确认。",
            this,
            new AggregateError([capture.failure, cause], "原采集失败及终止未确认。", {
              cause: capture.failure,
            }),
            () => closed,
          );
        }
      },
    };
    this.#active = capture;
    child.stdout.on("data", (chunk: Buffer) => {
      if (capture.failure !== undefined) return;
      if (!Buffer.isBuffer(chunk) || chunk.length > stdout.length - used) {
        capture.stop(
          new ClipboardImageFailure("invalid", "剪贴板图片超过5MiB decoded预算。", this),
        );
        return;
      }
      chunk.copy(stdout, used);
      used += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (capture.failure !== undefined) return;
      if (!Buffer.isBuffer(chunk) || chunk.length > stderr.length - errorUsed) {
        capture.stop(
          new ClipboardImageFailure("failed", "剪贴板工具错误输出超过4KiB，请使用/image。", this),
        );
        return;
      }
      chunk.copy(stderr, errorUsed);
      errorUsed += chunk.length;
    });
    const streamError = (cause: Error): void => {
      capture.stop(
        new ClipboardImageFailure("failed", "原剪贴板采集流失败，请使用/image。", this, cause),
      );
    };
    child.stdout.on("error", streamError);
    child.stderr.on("error", streamError);
    child.on("error", (cause: NodeJS.ErrnoException) => {
      const missing = cause.code === "ENOENT";
      capture.stop(
        new ClipboardImageFailure(
          missing ? "missing_tool" : "failed",
          missing
            ? `未找到剪贴板工具${command}；请安装对应工具或使用/image。`
            : "剪贴板工具失败，请使用/image。",
          this,
          cause,
        ),
      );
    });
    child.once("close", (value, ending) => {
      code = value;
      exitSignal = ending;
      capture.physicalClosed = true;
      if (this.#active === capture) this.#active = undefined;
      resolveClose();
    });
    const cancel = (): void => {
      capture.stop(
        new ClipboardImageFailure("cancelled", "剪贴板图片采集已取消。", this, signal?.reason),
      );
    };
    const timer = setTimeout(
      () =>
        capture.stop(
          new ClipboardImageFailure("timeout", "剪贴板图片采集超时，请使用/image。", this),
        ),
      CAPTURE_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      await Promise.race([closed, stopped]);
      if (!(await this.#waitClosed(capture)))
        throw new ClipboardImageFailure(
          "unconfirmed",
          "原剪贴板子进程或输出流尚未关闭，请勿重新采集。",
          this,
          capture.failure,
          () => closed,
        );
      if (capture.failure !== undefined) {
        if (capture.failure.kind === "unconfirmed")
          throw new ClipboardImageFailure(
            "failed",
            "原剪贴板采集已关闭，但终止过程中发生错误。",
            this,
            capture.failure,
          );
        throw capture.failure;
      }
      signal?.throwIfAborted();
      if (base64 && code === 3) return undefined;
      const errorText = stderr.subarray(0, errorUsed).toString("utf8").trim();
      if (
        command === "wl-paste" &&
        code === 1 &&
        (/^Nothing is copied[.!]?$/.test(errorText) ||
          errorText.startsWith('Clipboard content is not available as requested type "image/png"'))
      )
        return undefined;
      if (
        command === "xclip" &&
        code === 1 &&
        errorText === "Error: target image/png not available"
      )
        return undefined;
      if (code !== 0 || exitSignal !== null)
        throw new ClipboardImageFailure(
          "failed",
          command === "pngpaste"
            ? "剪贴板没有可转换的图片或转换失败；请使用/image。"
            : "剪贴板PNG采集失败；请检查显示服务或使用/image。",
          this,
          { exitCode: code, signal: exitSignal, stderr: errorText },
        );
      if (base64) {
        try {
          return validateImage({
            type: "image",
            mime: "image/png",
            dataB64: stdout.subarray(0, used).toString("utf8"),
          });
        } catch (cause) {
          throw new ClipboardImageFailure(
            "invalid",
            "剪贴板工具未返回有效PNG图片；本轮未添加图片。",
            this,
            cause,
          );
        }
      }
      const raw = stdout.subarray(0, used);
      if (detectImageMime(raw) !== "image/png")
        throw new ClipboardImageFailure(
          "invalid",
          "剪贴板工具未返回有效PNG图片；本轮未添加图片。",
          this,
        );
      return Buffer.from(raw);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      // Original streams keep draining until their actual close, including an unconfirmed child.
    }
  }

  drain(): Promise<unknown[]> {
    if (this.#draining !== undefined) return this.#draining;
    const capture = this.#active;
    const draining = Promise.resolve().then(async () => {
      if (capture !== undefined) {
        capture.stop(new ClipboardImageFailure("cancelled", "客户端已停止原剪贴板采集。", this));
        if (!(await this.#waitClosed(capture)))
          return [
            new ClipboardImageFailure(
              "unconfirmed",
              "原剪贴板采集关闭仍未确认。",
              this,
              capture.failure,
              () => capture.closed,
            ),
          ];
      }
      const reading = this.#reading;
      if (reading === undefined) return [];
      const outcomes = await Promise.allSettled([reading]);
      return outcomes.flatMap((entry) => (entry.status === "rejected" ? [entry.reason] : []));
    });
    this.#draining = draining;
    const clear = (): void => {
      if (this.#draining === draining) this.#draining = undefined;
    };
    void draining.then(clear, clear);
    return draining;
  }
}

/** Legacy bytes shape is preserved; real clients supply their same persistent acquisition owner. */
export function readClipboardImage(
  signal?: AbortSignal,
  owner = new ClipboardImages(),
): Promise<Uint8Array | undefined> {
  return owner.read(signal);
}
