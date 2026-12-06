/** A fresh exact input root keeps its original native grant through final Host reads. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { SandboxProcessOwner } from "./sandbox-process-owner.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";
import {
  inspectWindowsNativeArtifact,
  windowsNativeDirectory,
  type WindowsNativeArtifact,
} from "./windows-native-artifact.js";

const text = z.string().min(1).max(4096);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const domainSchema = z.strictObject({
  root: text,
  dataDirectory: text,
  networkMode: z.enum(["off", "proxy", "full"]),
  networkOwnerId: z.string().uuid(),
  networkPolicyId: digest,
  selectedAccountSid: z.string().regex(/^S-1-5-21-(?:\d+-){3}\d+$/u),
  installationSHA256: digest,
  rootVolume: z.string().regex(/^\d{1,20}$/u),
  rootFileId: z.string().regex(/^[a-f0-9]{32}$/u),
  dev: z.string().regex(/^\d{1,10}$/u),
  ino: z.string().regex(/^-?\d{1,19}$/u),
});
export type WindowsCheckerInputDomain = Readonly<z.infer<typeof domainSchema>>;
const frameSchema = z.strictObject({
  version: z.literal(1),
  ownerId: z.string().uuid(),
  message: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("input-ready"), domain: domainSchema }),
    z.strictObject({ type: z.literal("input-closed"), active: z.literal(0) }),
    z.strictObject({
      type: z.literal("failure"),
      stage: z.literal("input"),
      code: z.literal("input_permission_failed"),
    }),
    z.strictObject({ type: z.literal("failure-settled"), active: z.literal(0) }),
  ]),
});

export class WindowsCheckerInputLease {
  readonly ready: Promise<Readonly<z.infer<typeof domainSchema>>>;
  readonly #ownerId = randomUUID();
  readonly #process: SandboxProcessOwner;
  readonly #start: Promise<void>;
  readonly #writes = new Set<Promise<void>>();
  #resolveReady!: (value: z.infer<typeof domainSchema>) => void;
  #rejectReady!: (cause: unknown) => void;
  #child: ChildProcessWithoutNullStreams | undefined;
  #artifact: WindowsNativeArtifact | undefined;
  #domain: z.infer<typeof domainSchema> | undefined;
  #buffer = Buffer.alloc(0);
  #bytes = 0;
  #businessFailure: unknown;
  #nativeFailure = false;
  #protocolFailure: unknown;
  #artifactFailure: unknown;
  #retirementFailure: unknown;
  #receipt: "closed" | "failed" | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inputEnded = false;
  #closing: Promise<void> | undefined;
  #closed = false;

  constructor(
    private readonly options: {
      path: string;
      dataDirectory: string;
      network: Readonly<{ mode: "off" | "proxy" | "full"; ownerId: string; policyId: string }>;
      signal: AbortSignal;
      assertCurrent: () => void;
      progress: () => void;
    },
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    // Retirement callbacks must stay admissible after the business issuer is sealed.
    this.#process = new SandboxProcessOwner({
      assertCurrent: () => {},
      progress: () => {
        if (this.#process.snapshot.childClosed && this.#domain === undefined)
          this.#rejectReady(
            this.#businessFailure ?? this.#protocolFailure ?? new Error("输入权限未就绪"),
          );
        try {
          options.progress();
        } catch (cause) {
          this.#rejectBusiness(cause);
        }
      },
      rawSink: async (channel, bytes) => {
        this.#bytes += bytes.length;
        if (this.#bytes > 16384) throw new Error("输入权限原收据与诊断超过16KiB");
        if (channel === "stdout") this.#read(bytes);
      },
    });
    // The caller synchronously retains this instance before this microtask dispatches.
    this.#start = Promise.resolve()
      .then(() => {
        options.assertCurrent();
        options.signal.throwIfAborted();
        if (this.#closing !== undefined) throw new Error("输入权限准备已撤销");
        if (
          !isAbsolute(options.path) ||
          !isAbsolute(options.dataDirectory) ||
          options.path.includes("\0")
        )
          throw new Error("输入权限缺原绝对路径");
        this.#artifact = inspectWindowsNativeArtifact(windowsNativeDirectory());
        const child = spawn(this.#artifact.broker, ["checker-input"], {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        });
        this.#child = child;
        this.#process.bind(child, { stdin: "pipe", framed: true, stop: () => {} });
        child.stdout.on("data", (raw: Buffer) =>
          this.#process.capture("stdout", child.stdout, raw),
        );
        child.stderr.on("data", (raw: Buffer) =>
          this.#process.capture("stderr", child.stderr, raw),
        );
        this.#timer = setTimeout(
          () => this.#rejectBusiness(new Error("输入权限准备到期，原owner保留")),
          20000,
        );
        this.#send({
          type: "input-acquire",
          dataDirectory: options.dataDirectory,
          parent: dirname(options.path),
          name: basename(options.path),
          networkMode: options.network.mode,
          networkOwnerId: options.network.ownerId,
          networkPolicyId: options.network.policyId,
        });
        options.signal.addEventListener("abort", this.#abort, { once: true });
        if (options.signal.aborted) this.#abort();
      })
      .catch((cause: unknown) => {
        this.#rejectBusiness(cause);
        if (cause instanceof LinuxNativeCloseError) this.#artifactFailure = cause;
        if (this.#child === undefined) this.#process.notStarted(cause);
        else this.#protocolFailure ??= cause;
      });
    void this.ready.catch(() => undefined);
  }

  readonly #abort = (): void => {
    this.#rejectBusiness(this.options.signal.reason);
  };
  describe(
    dataDirectory: string,
    network: Readonly<{ mode: "off" | "proxy" | "full"; ownerId: string; policyId: string }>,
  ): WindowsCheckerInputDomain {
    this.assertCurrent();
    const domain = this.#domain;
    if (
      domain === undefined ||
      domain.dataDirectory !== dataDirectory ||
      domain.networkMode !== network.mode ||
      domain.networkOwnerId !== network.ownerId ||
      domain.networkPolicyId !== network.policyId
    )
      throw new Error("checker输入权限缺同原数据根或网络身份");
    return domain;
  }
  #rejectBusiness(cause: unknown): void {
    this.#businessFailure ??= cause ?? new Error("原输入准备已撤销");
    this.#rejectReady(this.#businessFailure);
    this.#clearTimer();
  }
  #clearTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
  #send(message: unknown, end = false): void {
    const child = this.#child;
    if (child === undefined || this.#inputEnded) return;
    const payload = Buffer.from(JSON.stringify({ version: 1, ownerId: this.#ownerId, message }));
    if (payload.length > 16384) throw new Error("输入权限原请求超过预算");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    this.#write(Buffer.concat([header, payload]), end);
  }
  #write(bytes: Buffer, end: boolean): void {
    const child = this.#child;
    if (child === undefined || this.#inputEnded) return;
    let settle!: () => void;
    const original = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#writes.add(original);
    let called = false;
    const callback = (cause?: Error | null): void => {
      if (called) {
        this.#protocolFailure ??= new Error("输入权限原write callback重复");
        return;
      }
      called = true;
      if (cause) {
        this.#protocolFailure ??= cause;
        this.#rejectBusiness(cause);
      }
      this.#writes.delete(original);
      settle();
    };
    try {
      if (end) {
        this.#inputEnded = true;
        child.stdin.end(bytes, callback);
      } else child.stdin.write(bytes, callback);
    } catch (cause) {
      this.#protocolFailure ??= cause;
      callback(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }
  #read(raw: Buffer): void {
    try {
      this.#buffer = Buffer.concat([this.#buffer, raw]);
      while (this.#buffer.length >= 4) {
        const size = this.#buffer.readUInt32LE(0);
        if (size === 0 || size > 16384) throw new Error("输入权限帧长度非法");
        if (this.#buffer.length < size + 4) return;
        const frame = frameSchema.parse(
          JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(this.#buffer.subarray(4, size + 4)),
          ) as unknown,
        );
        this.#buffer = this.#buffer.subarray(size + 4);
        if (frame.ownerId !== this.#ownerId || this.#receipt !== undefined)
          throw new Error("输入权限帧缺原owner或退休后重复");
        const message = frame.message;
        if (message.type === "input-ready") {
          const domain = message.domain;
          if (
            this.#domain !== undefined ||
            domain.root !== this.options.path ||
            domain.dataDirectory !== this.options.dataDirectory ||
            domain.networkMode !== this.options.network.mode ||
            domain.networkOwnerId !== this.options.network.ownerId ||
            domain.networkPolicyId !== this.options.network.policyId ||
            BigInt(domain.rootVolume) > 0xffff_ffff_ffff_ffffn ||
            BigInt(domain.dev) > 0xffff_ffffn ||
            BigInt(domain.ino) < -0x8000_0000_0000_0000n ||
            BigInt(domain.ino) > 0x7fff_ffff_ffff_ffffn
          )
            throw new Error("输入权限不是同原路径/安装请求/网络身份");
          this.#domain = Object.freeze(domain);
          this.#clearTimer();
          if (this.#closing === undefined && this.#businessFailure === undefined) {
            try {
              this.options.assertCurrent();
              this.options.signal.throwIfAborted();
              this.#resolveReady(domain);
            } catch (cause) {
              this.#rejectBusiness(cause);
            }
          }
        } else if (message.type === "failure") {
          if (this.#nativeFailure) throw new Error("输入权限重复失败帧");
          this.#nativeFailure = true;
          this.#rejectBusiness(new Error("原生输入权限准备或撤回失败"));
        } else {
          if (
            (message.type === "input-closed" &&
              (this.#closing === undefined || this.#domain === undefined || this.#nativeFailure)) ||
            (message.type === "failure-settled" && !this.#nativeFailure)
          )
            throw new Error("输入权限退休缺原close/失败依据");
          this.#receipt = message.type === "input-closed" ? "closed" : "failed";
          if (!this.#inputEnded) this.#write(Buffer.alloc(0), true);
        }
      }
    } catch (cause) {
      this.#protocolFailure ??= cause;
      this.#rejectBusiness(cause);
    }
  }

  /** Only local lease state: its caller already runs the original business guard. */
  assertCurrent(): void {
    if (
      this.#domain === undefined ||
      this.#closing !== undefined ||
      this.#businessFailure !== undefined ||
      this.#protocolFailure !== undefined ||
      this.#process.hasFailure ||
      this.#process.snapshot.childClosed
    )
      throw new Error("原checker输入权限已失效", {
        cause: this.#protocolFailure ?? this.#businessFailure,
      });
  }
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#clearTimer();
    this.options.signal.removeEventListener("abort", this.#abort);
    this.#rejectReady(new Error("原checker输入权限已封准入"));
    const original = Promise.resolve().then(async () => {
      await this.#start;
      if (this.#child !== undefined && this.#receipt === undefined)
        this.#send({ type: "input-close" }, true);
      await this.#process.drain();
      await Promise.allSettled([...this.#writes]);
      if (this.#artifactFailure !== undefined) throw this.#artifactFailure;
      try {
        this.#artifact?.close();
        this.#artifact = undefined;
      } catch (cause) {
        this.#artifactFailure ??= cause;
        throw cause;
      }
      const result = this.#process.snapshot;
      if (
        this.#protocolFailure !== undefined ||
        this.#buffer.length !== 0 ||
        (this.#process.hasFailure && this.#child !== undefined) ||
        result.exitSignal !== null ||
        (this.#child !== undefined &&
          (this.#receipt === "closed"
            ? result.exitCode !== 0
            : this.#receipt !== "failed" || result.exitCode !== 1))
      )
        throw new Error("原checker输入权限/全部后代或首次关闭未确认", {
          cause: this.#protocolFailure ?? this.#process.failure,
        });
      if (this.#retirementFailure !== undefined) throw this.#retirementFailure;
      this.#closed = true;
    });
    let timer: ReturnType<typeof setTimeout>;
    this.#closing = Promise.race([
      original,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          this.#retirementFailure ??= new Error("原输入权限收束到期，owner保留");
          reject(this.#retirementFailure);
        }, 10000);
      }),
    ]);
    void original.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    );
    return this.#closing;
  }
  assertClosed(): void {
    this.#process.assertSettled();
    if (
      !this.#closed ||
      this.#artifact !== undefined ||
      this.#artifactFailure !== undefined ||
      this.#retirementFailure !== undefined
    )
      throw new Error("原输入权限owner尚未闭合", {
        cause: this.#artifactFailure ?? this.#retirementFailure,
      });
  }
}
