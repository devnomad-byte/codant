/** Create a fresh host-only directory before any immutable artifact facts exist. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { isClosedWindowsPrivacyRejection } from "../runtime-privacy-win32.js";
import { SandboxProcessOwner } from "./sandbox-process-owner.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";
import { Win32Error, win32Ffi } from "./win32-ffi.js";
import {
  inspectWindowsNativeArtifact,
  windowsNativeDirectory,
  type WindowsNativeArtifact,
} from "./windows-native-artifact.js";

const receiptSchema = z.strictObject({
  version: z.literal(1),
  type: z.enum([
    "private-directory-created",
    "command-rule-file-created",
    "input-queue-file-created",
    "runtime-log-file-created",
    "sandbox-runtime-directory-created",
    "sandbox-runtime-facts-created",
  ]),
  requestId: z.string().uuid(),
  parent: z.string().min(1).max(4096),
  name: z.string().min(1).max(255),
  volume: z.string().regex(/^\d{1,20}$/u),
  fileId: z.string().regex(/^[a-f0-9]{32}$/u),
  dev: z.string().regex(/^\d{1,10}$/u),
  ino: z.string().regex(/^-?\d{1,19}$/u),
});
const nameCollisionSchema = receiptSchema
  .pick({ version: true, requestId: true, parent: true, name: true })
  .extend({ type: z.literal("runtime-log-object-exists") });
const creationResultSchema = z.union([receiptSchema, nameCollisionSchema]);

export class WindowsPrivateDirectory {
  readonly ready: Promise<Readonly<{ dev: string; ino: string }>>;
  readonly #original: Promise<z.infer<typeof receiptSchema>>;
  readonly #process: SandboxProcessOwner;
  #artifact: WindowsNativeArtifact | undefined;
  #closeFailure: unknown;
  #inspectionUnconfirmed = false;
  #inspectionFailure: unknown;
  #installationRejection: unknown;
  #nameCollision: Error | undefined;
  #closed = false;

  constructor(
    path: string,
    assertCurrent: () => void,
    parentIdentity?: Readonly<{ dev: bigint; ino: bigint }>,
    storageOperation:
      | "command-rule-object"
      | "input-queue-object"
      | "runtime-log-object"
      | "sandbox-runtime-object" = "command-rule-object",
  ) {
    const requestId = randomUUID();
    const output: Buffer[] = [];
    const diagnostic: Buffer[] = [];
    let bytes = 0;
    this.#process = new SandboxProcessOwner({
      assertCurrent,
      rawSink: async (channel, raw) => {
        bytes += raw.length;
        if (bytes > 16384) throw new Error("私有目录创建收据与诊断超过16KiB");
        (channel === "stdout" ? output : diagnostic).push(Buffer.from(raw));
      },
      progress: () => {},
    });
    // HuntArtifact holds this owner before this original microtask can dispatch IO.
    this.#original = Promise.resolve().then(async () => {
      let failure: unknown;
      let receipt: z.infer<typeof receiptSchema> | undefined;
      try {
        assertCurrent();
        if (!isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096)
          throw new Error("新私有目录缺原绝对路径");
        const nativeDirectory = windowsNativeDirectory();
        try {
          // This API returns no handle; only its direct missing-path result proves no inspection was dispatched.
          const api = win32Ffi();
          const attributes = api.getFileAttributesW(nativeDirectory);
          if (attributes === 0xffff_ffff) {
            const code = api.getLastError();
            const rejection = new Win32Error(
              "GetFileAttributesW",
              code,
              `原生辅助程序目录不可用：${nativeDirectory}`,
            );
            if (code === 2 || code === 3) this.#installationRejection = rejection;
            throw rejection;
          }
          this.#artifact = inspectWindowsNativeArtifact(nativeDirectory);
        } catch (error) {
          if (
            (this.#installationRejection !== undefined && error === this.#installationRejection) ||
            isClosedWindowsPrivacyRejection(error)
          )
            this.#installationRejection = error;
          else {
            this.#inspectionUnconfirmed = true;
            this.#inspectionFailure = error;
          }
          throw error;
        }
        const args = [dirname(path), basename(path), requestId];
        const child = spawn(
          this.#artifact.broker,
          parentIdentity === undefined
            ? ["private-directory", ...args]
            : [storageOperation, ...args, String(parentIdentity.dev), String(parentIdentity.ino)],
          {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
          },
        );
        // An unknown native first-close retains its original owner; never kill it
        // and then mistake process teardown for that native close acknowledgement.
        this.#process.bind(child, { stdin: "ignore", stop: () => {} });
        child.stdout.on("data", (raw: Buffer) =>
          this.#process.capture("stdout", child.stdout, raw),
        );
        child.stderr.on("data", (raw: Buffer) =>
          this.#process.capture("stderr", child.stderr, raw),
        );
        await this.#process.drain();
        if (this.#process.hasFailure) throw this.#process.failure;
        const result = this.#process.snapshot;
        if (result.exitCode !== 0 || result.exitSignal !== null)
          throw new Error("原生私有目录创建失败", {
            cause: Buffer.concat(diagnostic).toString("utf8"),
          });
        const raw = Buffer.concat(output);
        const text = raw.toString("utf8");
        if (!Buffer.from(text).equals(raw)) throw new Error("目录收据不是完整UTF8");
        const parsed = creationResultSchema.parse(JSON.parse(text) as unknown);
        if (
          parsed.requestId !== requestId ||
          parsed.parent !== dirname(path) ||
          parsed.name !== basename(path)
        )
          throw new Error("目录收据与原创建请求不符");
        if (parsed.type === "runtime-log-object-exists") {
          if (storageOperation !== "runtime-log-object" || parentIdentity === undefined)
            throw new Error("意外的日志对象冲突回执");
          this.#nameCollision = new Win32Error("NtCreateFile", 183);
          throw this.#nameCollision;
        }
        receipt = parsed;
        const queue = storageOperation === "input-queue-object";
        const fileName = queue ? "input-queue.sqlite" : "command-rules.sqlite";
        const expectedType =
          storageOperation === "sandbox-runtime-object"
            ? basename(path) === "facts.jsonl"
              ? "sandbox-runtime-facts-created"
              : "sandbox-runtime-directory-created"
            : storageOperation === "runtime-log-object" && basename(path).endsWith(".jsonl")
              ? "runtime-log-file-created"
              : parentIdentity !== undefined && basename(path) === fileName
                ? queue
                  ? "input-queue-file-created"
                  : "command-rule-file-created"
                : "private-directory-created";
        if (
          receipt.type !== expectedType ||
          BigInt(receipt.volume) > 0xffff_ffff_ffff_ffffn ||
          BigInt(receipt.dev) > 0xffff_ffffn ||
          BigInt(receipt.ino) < -0x8000_0000_0000_0000n ||
          BigInt(receipt.ino) > 0x7fff_ffff_ffff_ffffn
        )
          throw new Error("目录收据与原创建请求/身份不符");
        assertCurrent();
      } catch (error) {
        failure = error;
        if (error instanceof LinuxNativeCloseError) this.#closeFailure = error;
        if (this.#process.snapshot.childRecorded) this.#process.revoke(error);
        else this.#process.notStarted(error);
      }
      // Also on failure, wait for the same child, pipes and accepted callbacks.
      // A timeout rejects ready while this physical drain remains owned here.
      await this.#process.drain();
      try {
        if (this.#closeFailure !== undefined) throw this.#closeFailure;
        this.#artifact?.close();
        this.#artifact = undefined;
        this.#closed = !this.#inspectionUnconfirmed;
      } catch (error) {
        this.#closeFailure ??= error;
        if (failure === undefined) failure = error;
        else if (failure !== error) failure = new AggregateError([failure, error]);
      }
      if (failure !== undefined) throw failure;
      if (receipt === undefined) throw new Error("原私有目录未发行创建收据");
      return Object.freeze(receipt);
    });
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error("私有目录创建到期，原资源关闭尚未确认");
        this.#process.revoke(error);
        reject(error);
      }, 20000);
    });
    this.ready = Promise.race([this.#original, expired]);
    void this.#original.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    );
    void this.ready.catch(() => undefined);
  }

  async drain(): Promise<void> {
    await Promise.allSettled([this.#original]);
    this.assertSettled();
  }

  assertSettled(): void {
    this.#process.assertSettled();
    if (!this.#closed || this.#artifact !== undefined || this.#closeFailure !== undefined)
      throw new Error("原私有目录创建/辅助程序FD关闭尚未确认", {
        cause: this.#closeFailure ?? this.#inspectionFailure,
      });
  }

  hasClosedNameCollision(error: unknown): boolean {
    if (this.#nameCollision === undefined || error !== this.#nameCollision) return false;
    this.assertSettled();
    return true;
  }

  hasClosedInstallationRejection(error: unknown): boolean {
    if (
      error === undefined ||
      error !== this.#installationRejection ||
      this.#process.snapshot.childRecorded
    )
      return false;
    this.assertSettled();
    return true;
  }
}
