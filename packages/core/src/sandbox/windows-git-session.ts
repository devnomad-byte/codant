/** Private serial WASI invocations; only the final broker receipt closes the original OS Job. */
import type { ChildProcess } from "node:child_process";
import { z } from "zod";

import type {
  SandboxNativeContext,
  SandboxNativeControl,
  SandboxNativeHooks,
  SandboxNativeLaunch,
} from "./native-launch.js";
import { WindowsNativeFailure, windowsNativeFailureSchema } from "./windows-native-failure.js";
import type { WindowsGitReadScope, WindowsGitRequest } from "./windows-git-read-scope.js";

const messageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("prepared") }),
  z.strictObject({ type: z.literal("spawned"), pid: z.int().positive() }),
  z.strictObject({ type: z.literal("input-complete") }),
  z.strictObject({
    type: z.literal("output"),
    stream: z.enum(["stdout", "stderr"]),
    data: z.string().max(32768),
  }),
  z.strictObject({
    type: z.literal("usage"),
    bytes: z
      .int()
      .nonnegative()
      .max(4 * 1024 * 1024),
  }),
  z.strictObject({ type: z.literal("invocation-done"), code: z.int().min(0).max(255) }),
  z.strictObject({ type: z.literal("target-exit"), code: z.int().min(0).max(0xffffffff) }),
  z.strictObject({
    type: z.literal("tree-settled"),
    code: z.int().min(0).max(0xffffffff),
    active: z.literal(0),
    stopped: z.boolean(),
  }),
  windowsNativeFailureSchema,
]);
const frameSchema = z.strictObject({
  version: z.literal(1),
  ownerId: z.string().max(128),
  executionId: z.string().max(128),
  seq: z.int().positive().max(0xffffffff),
  message: messageSchema,
});
type Invocation = {
  seq: number;
  scope: WindowsGitReadScope;
  command: readonly string[];
  cwd: string;
  request: WindowsGitRequest & { sessionOutputLimit?: number };
  guard: () => void;
  resolve: (code: number) => void;
  reject: (cause: unknown) => void;
  phase: "preparing" | "authorizing" | "committed" | "running" | "completing";
  inputDone: boolean;
  usage: number | undefined;
  rawBytes: number;
  timer: ReturnType<typeof setTimeout>;
};

export class WindowsGitSession {
  #seq = 0;
  #current: Invocation | undefined;
  #context: SandboxNativeContext | undefined;
  #child: ChildProcess | undefined;
  #hooks: SandboxNativeHooks | undefined;
  #assertArtifact: (() => void) | undefined;
  #buffer = Buffer.alloc(0);
  #used = 0;
  #pid: number | undefined;
  #stopped = false;
  #finishing = false;
  #targetExit = false;
  #treeSettled = false;
  #closed = false;
  #nativeStarted = false;
  #outputEnded = false;
  #diagnosticsEnded = false;
  #dispatched = false;
  #code: number | null = null;
  #signal: NodeJS.Signals | null = null;
  #failure: unknown;
  readonly #writes = new Set<Promise<void>>();
  readonly #callbacks = new Set<Promise<void>>();
  #close: Promise<void> | undefined;
  constructor(
    private readonly options: {
      deadline: number;
      outputLimit: number;
      drainOutput: () => Promise<void>;
    },
  ) {}

  get deadline(): number {
    return this.options.deadline;
  }

  invoke(
    scope: WindowsGitReadScope,
    command: readonly string[],
    cwd: string,
    guard: () => void,
    deadline: number,
  ): Promise<number> {
    guard();
    if (
      this.#current ||
      this.#stopped ||
      this.#finishing ||
      this.#closed ||
      this.#failure !== undefined
    )
      throw new Error("Windows Git串行准备已占用或撤准入", { cause: this.#failure });
    const seq = ++this.#seq;
    const rawRequest = scope.request(command, cwd);
    // The first command can have a smaller local output/time allowance than the whole read.
    const request =
      seq === 1
        ? {
            ...rawRequest,
            deadlineUnixMs: this.options.deadline,
            sessionOutputLimit: this.options.outputLimit,
          }
        : rawRequest;
    return new Promise<number>((resolve, reject) => {
      const invocation: Invocation = {
        seq,
        scope,
        command: [...command],
        cwd,
        request,
        guard,
        resolve,
        reject,
        phase: "preparing",
        inputDone: false,
        usage: undefined,
        rawBytes: 0,
        timer: setTimeout(
          () => this.#reject(new Error("Windows Git原调用局部截止时间已耗尽")),
          Math.max(1, Math.min(deadline, this.options.deadline) - Date.now()),
        ),
      };
      this.#current = invocation;
      if (this.#child) this.#send({ type: "prepare", request });
    });
  }

  launch(
    context: SandboxNativeContext,
    artifact: {
      file: string;
      env: NodeJS.ProcessEnv;
      assertCurrent: () => void;
      close: () => void;
    },
  ): SandboxNativeLaunch {
    const current = this.#current;
    if (
      this.#context ||
      !current ||
      current.seq !== 1 ||
      context.readScope !== current.scope ||
      typeof context.command === "string" ||
      context.cwd !== current.cwd ||
      context.command.length !== current.command.length ||
      context.command.some((arg, i) => arg !== current.command[i])
    )
      throw new Error("Windows Git串行launch缺同原首调用");
    this.#context = context;
    this.#assertArtifact = artifact.assertCurrent;
    return {
      file: artifact.file,
      args: ["--broker"],
      env: artifact.env,
      stdio: ["pipe", "pipe", "pipe"],
      output: "framed",
      retainArtifactUntilClose: true,
      closeArtifact: artifact.close,
      start: (child, hooks) => this.#start(child, hooks),
    };
  }

  #send(message: unknown): void {
    const input = this.#child?.stdin,
      context = this.#context;
    if (!input || !context || this.#closed) throw new Error("Windows Git原串行控制输入已关闭");
    const body = Buffer.from(
      JSON.stringify({
        version: 1,
        ownerId: context.ownerId,
        executionId: context.executionId,
        seq: this.#seq,
        message,
      }),
    );
    if (body.length < 1 || body.length > 48 * 1024 * 1024)
      throw new Error("Windows Git原串行控制帧超过预算");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    let resolve!: () => void, reject!: (cause: unknown) => void;
    const pending = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.#writes.add(pending);
    void pending.catch(() => undefined);
    try {
      input.write(Buffer.concat([header, body]), (cause) => {
        this.#writes.delete(pending);
        if (cause) {
          reject(cause);
          this.#reject(cause);
        } else resolve();
      });
    } catch (cause) {
      // No original callback was received: keep the registered obligation and cause.
      this.#reject(cause);
    }
  }
  #reject(cause: unknown, protocolFailure = false): void {
    if (protocolFailure) this.#failure ??= cause;
    if (this.#current) {
      clearTimeout(this.#current.timer);
      this.#current.reject(cause);
    }
    this.#hooks?.fail(
      cause instanceof Error ? cause : new Error("Windows Git串行调用失败", { cause }),
    );
    this.stop();
  }
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#current) {
      clearTimeout(this.#current.timer);
      this.#current.reject(new Error("Windows Git原串行调用已停止", { cause: this.#failure }));
    }
    if (this.#child && !this.#closed && !this.#treeSettled) {
      try {
        this.#send({ type: "stop" });
      } catch (cause) {
        this.#failure ??= cause;
      }
    }
  }
  finish(): void {
    if (this.#stopped || this.#closed || this.#finishing) return;
    if (this.#current) throw new Error("Windows Git调用仍受理中，不能发送Finish");
    this.#finishing = true;
    if (this.#child) this.#send({ type: "finish" });
  }
  executionEnded(cause: unknown): void {
    if (!this.#treeSettled || this.#current) this.#reject(cause);
  }
  #start(child: ChildProcess, hooks: SandboxNativeHooks): SandboxNativeControl {
    if (this.#child || !child.stdin || !child.stdout || !child.stderr || !this.#current)
      throw new Error("Windows Git串行原管道缺失或重复绑定");
    this.#child = child;
    this.#hooks = hooks;
    this.#nativeStarted = child.pid !== undefined;
    this.#close = new Promise<void>((done) => {
      child.once("close", (code, signal) => {
        this.#closed = true;
        this.#code = code;
        this.#signal = signal;
        if (!this.#treeSettled) this.#reject(new Error("Windows Git原broker提前关闭"), true);
        done();
      });
    });
    child.once("spawn", () => {
      this.#nativeStarted = true;
    });
    child.on("error", (cause) => this.#reject(cause, true));
    for (const pipe of [child.stdin, child.stdout, child.stderr])
      pipe.on("error", (cause) => this.#reject(cause, true));
    child.stderr.on("data", () => {
      /* Native diagnostics are never persisted. */
    });
    child.stderr.once("end", () => {
      this.#diagnosticsEnded = true;
    });
    child.stdout.once("end", () => {
      this.#outputEnded = true;
      if (!this.#treeSettled || this.#buffer.length !== 0)
        this.#reject(new Error("Windows Git原控制EOF缺完整收束帧"), true);
    });
    child.stdout.once("close", () => {
      if (!this.#outputEnded) this.#reject(new Error("Windows Git原输出CLOSE缺正常EOF"), true);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        if (!Buffer.isBuffer(chunk) || this.#buffer.length + chunk.length > 1024 * 1024 + 65536)
          throw new Error("Windows Git原串行输出帧超过预算");
        this.#buffer = Buffer.concat([this.#buffer, chunk]);
        while (this.#buffer.length >= 4) {
          const length = this.#buffer.readUInt32LE(0);
          if (length < 1 || length > 1024 * 1024) throw new Error("Windows Git原输出帧长度无效");
          if (this.#buffer.length < length + 4) break;
          const frame = frameSchema.parse(
            JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(
                this.#buffer.subarray(4, length + 4),
              ),
            ),
          );
          this.#buffer = this.#buffer.subarray(length + 4);
          const context = this.#context;
          if (
            !context ||
            frame.ownerId !== context.ownerId ||
            frame.executionId !== context.executionId ||
            frame.seq !== this.#seq
          )
            throw new Error("Windows Git原调用身份或连续seq不符");
          this.#receive(frame.message);
        }
      } catch (cause) {
        this.#reject(cause, true);
      }
    });
    this.#send({ type: "prepare", request: this.#current.request });
    return {
      requestStop: () => this.stop(),
      drain: async () => {
        await this.#close;
        await Promise.allSettled([...this.#callbacks]);
        await Promise.all([...this.#writes]);
        this.#assertTree();
      },
      assertTreeSettled: () => this.#assertTree(),
    };
  }

  #receive(message: z.infer<typeof messageSchema>): void {
    const current = this.#current,
      hooks = this.#hooks;
    if (!hooks) throw new Error("Windows Git原串行观察器未绑定");
    if (message.type === "failure") throw new WindowsNativeFailure(message);
    if (message.type === "target-exit" && (this.#finishing || this.#stopped) && !this.#targetExit) {
      this.#targetExit = true;
      // Only a committed first invocation dispatches the original OS target.
      if (this.#dispatched) hooks.state("target-exit", message.code);
      return;
    }
    if (
      message.type === "tree-settled" &&
      this.#targetExit &&
      !this.#treeSettled &&
      (this.#finishing || (this.#stopped && message.stopped))
    ) {
      this.#treeSettled = true;
      const input = this.#child?.stdin;
      if (!input) throw new Error("Windows Git原Finish缺输入管道");
      let resolve!: () => void;
      const pending = new Promise<void>((done) => {
        resolve = done;
      });
      this.#writes.add(pending);
      try {
        input.end((cause?: Error | null) => {
          this.#writes.delete(pending);
          resolve();
          if (cause) this.#reject(cause, true);
        });
      } catch (cause) {
        this.#reject(cause, true);
      }
      return;
    }
    // Actual queued output cannot resume a stopped invocation or grant another Prepare.
    if (this.#stopped) return;
    if (!current) throw new Error("Windows Git原空闲阶段收到调用帧");
    if (message.type === "prepared" && current.phase === "preparing") {
      current.phase = "authorizing";
      const operation = (async () => {
        current.guard();
        current.scope.assertCurrent();
        this.#assertArtifact?.();
        if (current.seq === 1) {
          hooks.state("prepared");
          await hooks.authorize();
          this.#dispatched = true;
        }
        if (this.#stopped || this.#closed) return;
        current.guard();
        current.scope.assertCurrent();
        this.#assertArtifact?.();
        current.phase = "committed";
        this.#send({ type: "commit" });
      })();
      this.#callbacks.add(operation);
      void operation.then(
        () => this.#callbacks.delete(operation),
        (cause: unknown) => {
          this.#callbacks.delete(operation);
          this.#reject(cause);
        },
      );
    } else if (message.type === "spawned" && current.phase === "committed") {
      if (this.#pid !== undefined && this.#pid !== message.pid)
        throw new Error("Windows Git原worker身份改变");
      this.#pid = message.pid;
      current.phase = "running";
      if (current.seq === 1) hooks.state("spawned");
    } else if (
      message.type === "input-complete" &&
      current.phase === "running" &&
      !current.inputDone
    ) {
      current.inputDone = true;
      hooks.inputComplete();
    } else if (
      message.type === "output" &&
      current.phase === "running" &&
      current.inputDone &&
      current.usage === undefined
    ) {
      const raw = Buffer.from(message.data, "base64");
      if (raw.length < 1 || raw.length > 16384 || raw.toString("base64") !== message.data)
        throw new Error("Windows Git原输出编码无效");
      if (
        raw.length > current.request.outputLimit - current.rawBytes ||
        raw.length > this.options.outputLimit - this.#used - current.rawBytes
      )
        throw new Error("Windows Git原调用输出超过当前或累计预算");
      current.rawBytes += raw.length;
      hooks.output(message.stream, raw);
    } else if (
      message.type === "usage" &&
      current.phase === "running" &&
      current.inputDone &&
      current.usage === undefined
    ) {
      if (
        message.bytes < current.rawBytes ||
        message.bytes > current.request.outputLimit ||
        message.bytes > this.options.outputLimit - this.#used
      )
        throw new Error("Windows Git累计Usage超限");
      current.scope.recordUsage(message.bytes);
      current.usage = message.bytes;
      this.#used += message.bytes;
    } else if (
      message.type === "invocation-done" &&
      current.phase === "running" &&
      current.inputDone &&
      current.usage !== undefined
    ) {
      current.phase = "completing";
      const operation = (async () => {
        await Promise.all([...this.#writes]);
        await this.options.drainOutput();
        if (this.#stopped || this.#closed) throw new Error("Windows Git调用交付前原owner已停止");
        current.guard();
        clearTimeout(current.timer);
        this.#current = undefined;
        current.resolve(message.code);
      })();
      this.#callbacks.add(operation);
      void operation.then(
        () => this.#callbacks.delete(operation),
        (cause: unknown) => {
          this.#callbacks.delete(operation);
          this.#reject(cause);
        },
      );
    } else throw new Error("Windows Git原调用阶段顺序无效");
  }
  #assertTree(): void {
    if (this.#closed && !this.#nativeStarted && this.#writes.size === 0) return;
    if (
      !this.#closed ||
      !this.#treeSettled ||
      !this.#outputEnded ||
      !this.#diagnosticsEnded ||
      this.#buffer.length !== 0 ||
      this.#writes.size !== 0 ||
      this.#callbacks.size !== 0 ||
      this.#failure !== undefined ||
      this.#code !== 0 ||
      this.#signal !== null
    )
      throw new Error("Windows Git原Job/串行控制通道关闭未确认", { cause: this.#failure });
  }
}
