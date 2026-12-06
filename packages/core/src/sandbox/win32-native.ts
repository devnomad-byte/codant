/** Original Windows broker frames. No model argument can select a helper or issue a commit. */
import { join } from "node:path";
import { z } from "zod";
import type { SandboxNativeContext, SandboxNativeLaunch } from "./native-launch.js";
import { inspectWindowsNativeArtifact, windowsNativeDirectory } from "./windows-native-artifact.js";
import {
  isWindowsBrokerCommitFailure,
  isWindowsBrokerPreparationFailure,
  WindowsNativeFailure,
  windowsCommandBrokerFailureSchema,
  type WindowsNativeFailureFact,
} from "./windows-native-failure.js";

const messageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("prepared") }),
  z.strictObject({ type: z.literal("spawned"), pid: z.int().positive() }),
  z.strictObject({ type: z.literal("input-complete") }),
  z.strictObject({
    type: z.literal("usage"),
    bytes: z
      .int()
      .nonnegative()
      .max(4 * 1024 * 1024),
  }),
  z.strictObject({
    type: z.literal("output"),
    stream: z.enum(["stdout", "stderr"]),
    data: z.string().max(32768),
  }),
  z.strictObject({ type: z.literal("target-exit"), code: z.int().min(0).max(0xffffffff) }),
  z.strictObject({
    type: z.literal("tree-settled"),
    code: z.int().min(0).max(0xffffffff),
    active: z.literal(0),
    stopped: z.boolean(),
  }),
  z.strictObject({ type: z.literal("failure-settled"), active: z.literal(0) }),
  windowsCommandBrokerFailureSchema,
]);
const frameSchema = z.strictObject({
  version: z.literal(1),
  ownerId: z.string().max(128),
  executionId: z.string().max(128),
  message: messageSchema,
});
const MAX_FRAME = 1024 * 1024;
type CommandIdentity = Pick<SandboxNativeContext, "ownerId" | "executionId">;
const commandFailures = new WeakMap<
  object,
  CommandIdentity & { failure: WindowsNativeFailureFact }
>();

/** Only an accepted failure frame from this execution can supply the diagnostic. */
export function windowsCommandFailureFact(
  cause: unknown,
  identity: CommandIdentity,
): WindowsNativeFailureFact | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const source = commandFailures.get(cause);
  if (source?.ownerId === identity.ownerId && source.executionId === identity.executionId)
    return source.failure;
  return undefined;
}

export async function prepareWindowsNativeLaunch(
  context: SandboxNativeContext,
): Promise<SandboxNativeLaunch> {
  if (process.platform !== "win32") throw new Error("Windows native launch requires Windows");
  const runtime = context.windowsRuntime;
  const network = context.network;
  const networkIdentity = context.networkIdentity;
  if (!runtime || !network || !networkIdentity) throw new Error("Windows 原沙箱/网络 owner 不完整");
  runtime.assertCurrent();
  const route = await runtime.prepare();
  runtime.assertCurrent();
  const codeDomain = context.checkerCode?.describe(context.dataDirectory);
  const inputDomains = context.checkerInputs?.map((original) =>
    original.describe(context.dataDirectory, {
      mode: network.policy.mode,
      ...networkIdentity,
    }),
  );
  if (inputDomains !== undefined && inputDomains.length !== 2)
    throw new Error("typed checker必须使用本次两个原输入权限owner");
  const artifact = inspectWindowsNativeArtifact(windowsNativeDirectory(), context.workspaceRoot);
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(context.env))
    if (value !== undefined) environment[key] = value;
  environment.TEMP = context.tempDir;
  environment.TMP = context.tempDir;
  if (network.policy.mode === "proxy") {
    const proxy = `http://127.0.0.1:${String(route.port)}`;
    for (const name of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ])
      environment[name] = proxy;
    environment.NO_PROXY = "";
    environment.no_proxy = "";
  }
  // Preserve the existing cmd.exe shell language. Native app selection is a fixed system path.
  const command =
    typeof context.command === "string"
      ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")]
      : [...context.command];
  const request = {
    ownerId: context.ownerId,
    executionId: context.executionId,
    ...(codeDomain === undefined ? {} : { codeDomain }),
    ...(inputDomains === undefined ? {} : { inputDomains }),
    identity: context.identity ?? null,
    dataDirectory: context.dataDirectory,
    workspaceRoot: context.workspaceRoot,
    tempDir: context.tempDir,
    cwd: context.cwd,
    mode: context.mode,
    command,
    shellCommand: typeof context.command === "string" ? context.command : null,
    environment,
    stdin: context.stdin ?? null,
    readOnlyRoots: context.readOnlyRoots,
    writableRoots: context.writableRoots,
    missingReadOnlyRoots: context.missingReadOnlyRoots,
    network: {
      ...context.networkIdentity,
      mode: network.policy.mode,
      proxyPort: route.port,
      routeSid: route.sid,
    },
  };
  return prepareWindowsFramedLaunch(context, {
    file: artifact.broker,
    args: ["execute"],
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    request,
    assertCurrent: () => runtime.assertCurrent(),
    closeArtifact: () => artifact.close(),
    preparationMs: 20000,
    failureRetirement: true,
  });
}

/** Same original owner/commit/IO controller for the two fixed Windows brokers. */
export function prepareWindowsFramedLaunch(
  context: SandboxNativeContext,
  options: {
    file: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    request: unknown;
    assertCurrent: () => void;
    closeArtifact: () => void;
    preparationMs: number;
    usage?: (bytes: number) => void;
    maximumPrepareBytes?: number;
    /** Only the ordinary broker owns the reviewed failed-execution retirement producer. */
    failureRetirement?: true;
  },
): SandboxNativeLaunch {
  return {
    file: options.file,
    args: options.args,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    output: "framed",
    closeArtifact: options.closeArtifact,
    start(child, hooks) {
      const input = child.stdin,
        output = child.stdout,
        diagnostics = child.stderr;
      if (!input || !output || !diagnostics) throw new Error("Windows 原生控制管道缺失");
      let bytes = Buffer.alloc(0);
      let phase:
        | "initial"
        | "authorizing"
        | "committed"
        | "spawned"
        | "exit"
        | "failure-retiring"
        | "settled" = "initial";
      let stopped = false,
        closed = false,
        inputDone = false,
        nativeStarted = child.pid !== undefined;
      let failure: Error | undefined, authorization: Promise<void> | undefined;
      let businessFailure: WindowsNativeFailure | undefined,
        failureRetired = false;
      let usageReceived = false;
      let brokerCode: number | null = null,
        brokerSignal: NodeJS.Signals | null = null;
      const writes = new Set<Promise<void>>();
      let resolveClose!: () => void;
      const closure = new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
      const fail = (cause: unknown): void => {
        const error = cause instanceof Error ? cause : new Error("Windows 原生控制失败");
        failure ??= error;
        hooks.fail(error);
      };
      const send = (message: unknown): void => {
        const body = Buffer.from(
          JSON.stringify({
            version: 1,
            ownerId: context.ownerId,
            executionId: context.executionId,
            message,
          }),
        );
        if (body.length > (options.maximumPrepareBytes ?? MAX_FRAME)) {
          fail(new Error("Windows 控制帧超过预算"));
          return;
        }
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
          finish = resolve;
        });
        writes.add(pending);
        try {
          input.write(Buffer.concat([header, body]), (cause) => {
            if (cause) fail(cause);
            writes.delete(pending);
            finish();
          });
        } catch (cause) {
          writes.delete(pending);
          finish();
          fail(cause);
        }
      };
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        if (!closed && phase !== "settled" && phase !== "failure-retiring") send({ type: "stop" });
      };
      const timer = setTimeout(() => {
        fail(new Error("Windows 原生准备超时"));
        stop();
      }, options.preparationMs);
      child.once("spawn", () => {
        nativeStarted = true;
      });
      child.once("error", (cause) => {
        fail(cause);
        stop();
      });
      child.once("close", (code, signal) => {
        brokerCode = code;
        brokerSignal = signal;
        clearTimeout(timer);
        closed = true;
        resolveClose();
      });
      input.on("error", fail);
      output.on("error", fail);
      diagnostics.on("error", fail);
      diagnostics.on("data", () => {
        /* Raw native diagnostics can contain paths; never persist them. */
      });
      output.on("data", (chunk: Buffer) => {
        try {
          if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > MAX_FRAME + 65536)
            throw new Error("Windows 原生帧超过预算");
          bytes = Buffer.concat([bytes, chunk]);
          while (bytes.length >= 4) {
            const length = bytes.readUInt32LE(0);
            if (length < 1 || length > MAX_FRAME) throw new Error("Windows 原生帧长度非法");
            if (bytes.length < length + 4) break;
            const frame = frameSchema.parse(
              JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, length + 4)),
              ),
            );
            bytes = bytes.subarray(length + 4);
            if (frame.ownerId !== context.ownerId || frame.executionId !== context.executionId)
              throw new Error("Windows 原生身份不匹配");
            const message = frame.message;
            if (message.type === "prepared" && phase === "initial") {
              phase = "authorizing";
              hooks.state("prepared");
              authorization = hooks
                .authorize()
                .then(() => {
                  if (stopped || closed) return;
                  options.assertCurrent();
                  phase = "committed";
                  clearTimeout(timer);
                  send({ type: "commit" });
                })
                .catch((cause: unknown) => {
                  // No Commit was sent. Preserve the business rejection while
                  // still requiring the original stop/Job/pipe closure receipts.
                  hooks.fail(
                    cause instanceof Error ? cause : new Error("Windows 原生授权失败", { cause }),
                  );
                  stop();
                });
            } else if (message.type === "spawned" && phase === "committed") {
              phase = "spawned";
              hooks.state("spawned");
            } else if (message.type === "output" && (phase === "spawned" || phase === "exit")) {
              const raw = Buffer.from(message.data, "base64");
              if (raw.length > 16384 || raw.toString("base64") !== message.data)
                throw new Error("Windows 输出编码非法");
              hooks.output(message.stream, raw);
            } else if (
              message.type === "input-complete" &&
              (phase !== "initial" || (stopped && options.usage !== undefined)) &&
              phase !== "settled" &&
              phase !== "failure-retiring" &&
              !inputDone
            ) {
              inputDone = true;
              hooks.inputComplete();
            } else if (
              message.type === "usage" &&
              options.usage &&
              !usageReceived &&
              phase === "spawned"
            ) {
              options.usage(message.bytes);
              usageReceived = true;
            } else if (
              message.type === "target-exit" &&
              (phase === "spawned" ||
                (stopped && options.usage !== undefined && phase !== "exit" && phase !== "settled"))
            ) {
              const committed = phase === "committed" || phase === "spawned";
              phase = "exit";
              // Before Commit this is a stop-protocol receipt, not a target exit.
              if (committed) hooks.state("target-exit", message.code);
            } else if (
              message.type === "tree-settled" &&
              inputDone &&
              (phase === "exit" || (stopped && message.stopped && phase === "authorizing"))
            ) {
              phase = "settled";
              input.end();
            } else if (message.type === "failure") {
              const preparationFailure = isWindowsBrokerPreparationFailure(message.code);
              const commitFailure = isWindowsBrokerCommitFailure(message.code);
              if (preparationFailure && (!options.failureRetirement || phase !== "initial"))
                throw new Error("Windows 原生准备阶段错误码不适用于当前控制通道");
              if (commitFailure && (!options.failureRetirement || phase !== "committed"))
                throw new Error("Windows 原生提交阶段错误码不适用于当前控制通道");
              const cause = new WindowsNativeFailure(message);
              if (
                options.failureRetirement &&
                message.stage === "broker" &&
                (message.code === "native_execution_failed" ||
                  preparationFailure ||
                  commitFailure) &&
                businessFailure === undefined &&
                phase !== "settled" &&
                phase !== "failure-retiring"
              ) {
                // The business callback synchronously requests stop. Revoke all further
                // Commit/Stop sends before calling it. Physical retirement still needs proof.
                businessFailure = cause;
                commandFailures.set(cause, {
                  ownerId: frame.ownerId,
                  executionId: frame.executionId,
                  failure: Object.freeze(message),
                });
                phase = "failure-retiring";
                stopped = true;
                clearTimeout(timer);
                hooks.fail(cause);
              } else throw cause;
            } else if (
              message.type === "failure-settled" &&
              options.failureRetirement &&
              businessFailure !== undefined &&
              phase === "failure-retiring" &&
              !failureRetired
            ) {
              failureRetired = true;
              phase = "settled";
              input.end();
            } else throw new Error("Windows 原生阶段顺序非法");
          }
        } catch (cause) {
          fail(cause);
          stop();
        }
      });
      send({ type: "prepare", request: options.request });
      return {
        get failedExecutionRetired() {
          return failureRetired;
        },
        requestStop: stop,
        async drain() {
          await closure;
          await authorization;
          await Promise.all([...writes]);
          this.assertTreeSettled();
        },
        assertTreeSettled() {
          if (closed && !nativeStarted && writes.size === 0) return;
          if (
            !closed ||
            phase !== "settled" ||
            bytes.length !== 0 ||
            writes.size !== 0 ||
            failure ||
            (!stopped && options.usage !== undefined && !usageReceived) ||
            brokerCode !== (failureRetired ? 1 : 0) ||
            brokerSignal !== null
          )
            throw new Error("Windows 原 Job/控制通道关闭未确认", { cause: failure });
        },
      };
    },
  };
}
