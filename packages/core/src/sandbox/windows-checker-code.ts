/** One original native code-domain owner; no path list or model input can issue it. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  inspectWindowsNativeArtifact,
  windowsNativeDirectory,
  type WindowsNativeArtifact,
} from "./windows-native-artifact.js";
import { WindowsNativeFailure, windowsNativeFailureSchema } from "./windows-native-failure.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const path = z.string().min(1).max(4096);
const domainSchema = z.strictObject({
  version: z.literal(1),
  hostExecutable: path,
  root: path,
  manifestSHA256: digest,
  rootVolume: z.string().min(1).max(128),
  rootFileId: z.string().min(1).max(128),
  sealSHA256: digest,
  installationSHA256: digest,
});
export type WindowsCheckerCodeDomain = Readonly<z.infer<typeof domainSchema>>;
const messageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("code-ready"), codeDomain: domainSchema }),
  z.strictObject({ type: z.literal("code-closed"), active: z.literal(0) }),
  z.strictObject({ type: z.literal("failure-settled"), active: z.literal(0) }),
  windowsNativeFailureSchema,
]);
const frameSchema = z.strictObject({
  version: z.literal(1),
  ownerId: z.string().min(1).max(128),
  executionId: z.string().min(1).max(128),
  message: messageSchema,
});
const issued = new WeakSet<WindowsCheckerCodeLease>();
const MAX_FRAME = 1024 * 1024;
// Observe the native 120 s preparation budget plus process startup and retirement.
const PREPARATION_OBSERVATION_MS = 150_000;
const MAX_DIAGNOSTIC_BYTES = 16 * 1024;

const nativePreparationPhases = {
  "code initial tree capture": "tree-capture",
  "code reloaded tree capture": "tree-capture",
  "code initial RX inspection": "access-inspection",
  "code reloaded RX inspection": "access-inspection",
  "code RX preparation": "access-preparation",
  "code installation metadata preparation": "ancestor-preparation",
  "code domain seal": "seal",
} as const;
const nativePreparationCauses = {
  "code manifest preparation expired": "manifest-deadline",
  "code tree preparation expired": "tree-deadline",
  "code graph preparation expired": "graph-deadline",
  "code registry acquisition expired": "registry-deadline",
  "checker installation DACL unavailable": "installation-dacl-unavailable",
  "checker installation ACL denies attribute access": "installation-attributes-denied",
  "code preparation stopped or expired": "preparation-stopped-or-expired",
  "original code preparation stopped or expired": "preparation-stopped-or-expired",
} as const;
const nativeDiagnosticPhrases = new Map(Object.entries(nativePreparationCauses));
const nativeDiagnosticPhases = new Map(Object.entries(nativePreparationPhases));
export type WindowsCheckerCodeDiagnostic =
  | (typeof nativePreparationPhases)[keyof typeof nativePreparationPhases]
  | (typeof nativePreparationCauses)[keyof typeof nativePreparationCauses];

function confirmedNativeDiagnostic(bytes: Buffer): WindowsCheckerCodeDiagnostic | undefined {
  // The verified broker uses anyhow's single-error Debug report on stderr. Do not
  // put its original text, path, or any unrecognized output in a setup result.
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  if (lines.pop() !== "") return undefined;
  const headline = lines.shift();
  if (!headline?.startsWith("Error: ")) return undefined;
  const message = headline.slice("Error: ".length);
  if (lines.length === 0) return nativeDiagnosticPhrases.get(message);
  const phase = nativeDiagnosticPhases.get(message);
  if (phase === undefined || lines.shift() !== "" || lines.shift() !== "Caused by:")
    return undefined;
  if (lines.length === 0 || lines.length > 16) return undefined;
  let lastCause = "";
  for (const [index, line] of lines.entries()) {
    const prefix = lines.length === 1 ? "    " : `${String(index).padStart(5)}: `;
    if (!line.startsWith(prefix)) return undefined;
    lastCause = line.slice(prefix.length);
  }
  return nativeDiagnosticPhrases.get(lastCause) ?? phase;
}

export type WindowsCheckerCodePreparationFailure =
  | "preflight-failed"
  | "spawn-failed"
  | "protocol-failed"
  | "observation-timeout"
  | "native_execution_failed"
  | "cancelled";

/** Registered synchronously before its first native operation starts in ready. */
export class WindowsCheckerCodeLease {
  readonly ready: Promise<void>;
  readonly #ownerId = randomUUID();
  readonly #executionId = randomUUID();
  readonly #pipes = new Set<object>();
  #child: ChildProcessWithoutNullStreams | undefined;
  #artifact: WindowsNativeArtifact | undefined;
  #domain: WindowsCheckerCodeDomain | undefined;
  #businessFailure: Error | undefined;
  #protocolFailure: unknown;
  #childClosed = false;
  #spawned = false;
  #spawnFailed = false;
  #exitCode: number | null = null;
  #signal: NodeJS.Signals | null = null;
  #writes = 0;
  #closeRequested = false;
  #receipt: "closed" | "failed" | undefined;
  #buffer = Buffer.alloc(0);
  #diagnosticBytes = 0;
  readonly #diagnostics: Buffer[] = [];
  #preparationDiagnostic: WindowsCheckerCodeDiagnostic | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #readiness: true | WindowsCheckerCodePreparationFailure | undefined;
  #resolveReady!: () => void;
  #rejectReady!: (cause: unknown) => void;
  #originalClose: Promise<void> | undefined;
  readonly #childDone: Promise<void>;
  #resolveChildDone!: () => void;
  #closed = false;

  constructor(
    private readonly options: {
      readonly dataDirectory: string;
      readonly configSource?: string;
      readonly hostExecutable: string;
      readonly manifestSHA256: string;
      readonly signal: AbortSignal;
      readonly assertCurrent: () => void;
      readonly progress: () => void;
    },
  ) {
    this.#childDone = new Promise((resolve) => {
      this.#resolveChildDone = resolve;
    });
    this.ready = new Promise((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    issued.add(this);
    void this.ready.catch(() => undefined);
    void Promise.resolve()
      .then(() => this.#start())
      .catch((cause: unknown) => {
        this.#protocolFailure ??= cause;
        const reason = this.options.signal.aborted
          ? "cancelled"
          : this.#child !== undefined
            ? "protocol-failed"
            : this.#artifact === undefined
              ? "preflight-failed"
              : "spawn-failed";
        this.#rejectPreparation(reason, cause);
        if (this.#child === undefined) {
          this.#childClosed = true;
          this.#spawnFailed = true;
          this.#observeClosed();
        }
        this.requestClose();
      });
  }

  get preparationFailure(): WindowsCheckerCodePreparationFailure | undefined {
    return this.#readiness === true ? undefined : this.#readiness;
  }

  get preparationDiagnostic(): WindowsCheckerCodeDiagnostic | undefined {
    return this.#preparationDiagnostic;
  }

  #rejectPreparation(reason: WindowsCheckerCodePreparationFailure, cause: unknown): void {
    if (this.#readiness !== undefined) return;
    this.#readiness = reason;
    this.#rejectReady(cause);
  }

  #start(): void {
    if (process.platform !== "win32") throw new Error("checker代码域需要Windows原生实现");
    this.options.assertCurrent();
    this.options.signal.throwIfAborted();
    if (this.#closeRequested) throw new Error("原checker代码准备已撤销");
    digest.parse(this.options.manifestSHA256);
    this.#artifact = inspectWindowsNativeArtifact(windowsNativeDirectory());
    const child = spawn(this.#artifact.broker, ["checker-code"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    this.#child = child;
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      this.#pipes.add(stream);
      stream.once("close", () => {
        this.#pipes.delete(stream);
        this.#progress();
      });
      stream.on("error", (cause: Error) => this.#fail(cause));
    }
    child.once("spawn", () => {
      this.#spawned = true;
    });
    child.on("error", (cause: Error) => {
      if (!this.#spawned) this.#spawnFailed = true;
      this.#fail(cause, this.#spawned ? "protocol-failed" : "spawn-failed");
    });
    child.once("close", (code, signal) => {
      this.#childClosed = true;
      this.#exitCode = code;
      this.#signal = signal;
      this.#clearTimer();
      this.options.signal.removeEventListener("abort", this.#abort);
      if (this.#buffer.length !== 0) this.#fail(new Error("checker代码域帧未完整闭合"));
      if (this.#domain === undefined)
        this.#rejectPreparation(
          "protocol-failed",
          this.#businessFailure ?? this.#protocolFailure ?? new Error("代码准备未确认"),
        );
      this.#observeClosed();
      this.#progress();
    });
    child.stdout.on("data", (chunk: Buffer) => this.#read(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.#diagnosticBytes += chunk.length;
      if (this.#diagnosticBytes > MAX_DIAGNOSTIC_BYTES) {
        this.#diagnostics.length = 0;
        this.#fail(new Error("checker代码准备诊断超过预算"));
        return;
      }
      this.#diagnostics.push(chunk);
    });
    this.#timer = setTimeout(() => {
      this.#rejectPreparation(
        "observation-timeout",
        new Error("checker代码准备到期，原资源继续保留"),
      );
      this.requestClose();
    }, PREPARATION_OBSERVATION_MS);
    this.#write({
      type: "code-acquire",
      dataDirectory: this.options.dataDirectory,
      ...(this.options.configSource === undefined
        ? {}
        : { configSource: this.options.configSource }),
      hostExecutable: this.options.hostExecutable,
      manifestSHA256: this.options.manifestSHA256,
    });
    this.options.signal.addEventListener("abort", this.#abort, { once: true });
    if (this.options.signal.aborted) this.#abort();
  }

  readonly #abort = (): void => {
    this.#rejectPreparation(
      "cancelled",
      this.options.signal.reason ?? new Error("原checker代码准备已取消"),
    );
    // Once issued, this Hunt's lease outlives cancelled Host reads and checker IO.
    if (this.#domain === undefined) this.requestClose();
  };

  #progress(): void {
    this.#observeClosed();
    try {
      this.options.progress();
    } catch (cause) {
      this.#fail(cause);
    }
  }

  #observeClosed(): void {
    if (this.#childClosed && this.#pipes.size === 0 && this.#writes === 0) this.#resolveChildDone();
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #fail(cause: unknown, reason: "protocol-failed" | "spawn-failed" = "protocol-failed"): void {
    this.#protocolFailure ??= cause;
    this.#rejectPreparation(reason, cause);
    if (this.#domain === undefined) this.requestClose();
  }

  #write(message: unknown): void {
    const child = this.#child;
    if (child === undefined || this.#childClosed) return;
    const bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        ownerId: this.#ownerId,
        executionId: this.#executionId,
        message,
      }),
    );
    if (bytes.length > MAX_FRAME) {
      this.#fail(new Error("checker代码域控制帧超过预算"));
      return;
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length);
    this.#writes++;
    try {
      child.stdin.write(Buffer.concat([header, bytes]), (cause) => {
        this.#writes--;
        if (cause) this.#fail(cause);
        this.#progress();
      });
    } catch (cause) {
      this.#writes--;
      this.#fail(cause);
    }
  }

  #read(chunk: Buffer): void {
    try {
      // Consume incrementally: each frame has an independent size bound, not the whole chunk.
      for (let offset = 0; offset < chunk.length;) {
        const target = this.#buffer.length < 4 ? 4 : this.#buffer.readUInt32LE(0) + 4;
        if (target < 5 || target > MAX_FRAME + 4) {
          if (this.#buffer.length >= 4) throw new Error("checker代码域帧大小非法");
        }
        const take = Math.min(target - this.#buffer.length, chunk.length - offset);
        this.#buffer = Buffer.concat([this.#buffer, chunk.subarray(offset, offset + take)]);
        offset += take;
        if (this.#buffer.length < 4) continue;
        const length = this.#buffer.readUInt32LE(0);
        if (length === 0 || length > MAX_FRAME) throw new Error("checker代码域帧大小非法");
        if (this.#buffer.length !== length + 4) continue;
        const frame = frameSchema.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(this.#buffer.subarray(4))),
        );
        this.#buffer = Buffer.alloc(0);
        if (frame.ownerId !== this.#ownerId || frame.executionId !== this.#executionId)
          throw new Error("checker代码域不是原owner的回执");
        const message = frame.message;
        if (this.#receipt !== undefined) throw new Error("checker代码域退休后仍有额外帧");
        if (message.type === "code-ready") {
          if (this.#domain !== undefined || this.#businessFailure !== undefined)
            throw new Error("checker代码域重复或失败后发行");
          const domain = message.codeDomain;
          if (
            domain.hostExecutable !== this.options.hostExecutable ||
            domain.root !== join(dirname(this.options.hostExecutable), "checker-runtime") ||
            domain.manifestSHA256 !== this.options.manifestSHA256
          )
            throw new Error("checker代码域不属于当前固定构建来源");
          this.#domain = Object.freeze(domain);
          this.#clearTimer();
          if (!this.#closeRequested) {
            this.options.assertCurrent();
            this.options.signal.throwIfAborted();
            if (this.#readiness === undefined) {
              this.#readiness = true;
              this.#resolveReady();
            }
          }
        } else if (message.type === "failure") {
          if (
            message.stage !== "broker" ||
            message.code !== "native_execution_failed" ||
            this.#businessFailure !== undefined ||
            (this.#domain !== undefined && !this.#closeRequested)
          )
            throw new WindowsNativeFailure(message);
          this.#businessFailure = new WindowsNativeFailure(message);
          this.#rejectPreparation("native_execution_failed", this.#businessFailure);
          this.#closeRequested = true;
          this.#clearTimer();
        } else if (message.type === "failure-settled") {
          if (this.#businessFailure === undefined) throw new Error("代码域退休缺原业务失败");
          this.#receipt = "failed";
          this.#child?.stdin.end();
        } else {
          if (!this.#closeRequested || this.#businessFailure !== undefined)
            throw new Error("代码域关闭缺原关闭请求或业务状态错误");
          this.#receipt = "closed";
          this.#child?.stdin.end();
        }
      }
    } catch (cause) {
      this.#fail(cause);
    }
  }

  assertCurrent(dataDirectory = this.options.dataDirectory): void {
    if (
      !issued.has(this) ||
      this.#domain === undefined ||
      this.#closeRequested ||
      this.#childClosed ||
      this.#businessFailure !== undefined ||
      this.#protocolFailure !== undefined ||
      dataDirectory !== this.options.dataDirectory
    )
      throw new Error("原checker只读代码使用权未就绪或已撤销");
    this.options.assertCurrent();
    this.options.signal.throwIfAborted();
  }

  describe(dataDirectory = this.options.dataDirectory): WindowsCheckerCodeDomain {
    this.assertCurrent(dataDirectory);
    const original = this.#domain;
    if (original === undefined) throw new Error("原checker代码域未发行");
    return original;
  }

  requestClose(): void {
    if (this.#closeRequested) return;
    this.#closeRequested = true;
    this.#clearTimer();
    this.#rejectPreparation("cancelled", new Error("原checker代码使用权已撤销"));
    this.#write({ type: "code-close" });
  }

  close(): Promise<void> {
    if (this.#originalClose !== undefined) return this.#originalClose;
    this.requestClose();
    this.#originalClose = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.#childDone,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("原checker代码资源关闭未确认，owner保留")),
              10000,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (
        !this.#childClosed ||
        this.#pipes.size !== 0 ||
        this.#writes !== 0 ||
        this.#signal !== null
      )
        throw new Error("原checker代码进程、管道或写callback尚未闭合");
      const failedSpawn = this.#spawnFailed && !this.#spawned;
      if (this.#protocolFailure instanceof LinuxNativeCloseError) throw this.#protocolFailure;
      if (
        !failedSpawn &&
        (this.#protocolFailure !== undefined ||
          this.#buffer.length !== 0 ||
          (this.#receipt === "closed"
            ? this.#exitCode !== 0
            : this.#receipt !== "failed" || this.#exitCode !== 1))
      )
        throw new Error("原checker代码原生退休证明未确认", { cause: this.#protocolFailure });
      this.#artifact?.close();
      this.#closed = true;
      if (this.#receipt === "failed" && this.#readiness === "native_execution_failed") {
        this.#preparationDiagnostic = confirmedNativeDiagnostic(Buffer.concat(this.#diagnostics));
      }
      this.#diagnostics.length = 0;
      this.#progress();
    })();
    return this.#originalClose;
  }

  assertClosed(): void {
    if (!issued.has(this) || !this.#closed) throw new Error("原checker代码owner尚未实际关闭");
  }
}
