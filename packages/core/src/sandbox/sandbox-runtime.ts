import { WindowsNativeRuntime } from "./win32-native-runtime.js";
import type { SandboxNetworkBinding } from "./sandbox-network.js";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { realpathSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { assertPrivateRuntimePath, filesystemPathKey } from "../platform.js";
import {
  WindowsCheckerCodeLease,
  type WindowsCheckerCodeDiagnostic,
  type WindowsCheckerCodePreparationFailure,
} from "./windows-checker-code.js";
import {
  usesNativeWindowsPrivateStorage,
  WindowsSandboxRuntimeStorage,
} from "./windows-private-storage.js";

declare const __CODANT_STANDALONE__: boolean;
declare const __CODANT_CHECKER_MANIFEST_SHA256__: string;

export const sandboxResourceReasonSchema = z.enum([
  "none",
  "prepare_failed",
  "dispatch_failed",
  "cancelled",
  "timed_out",
  "tree_unconfirmed",
  "io_unconfirmed",
  "record_failed",
  "owner_stopped",
  "control_failed",
  "artifact_failed",
  "close_failed",
]);
export type SandboxResourceReason = z.infer<typeof sandboxResourceReasonSchema>;
export const sandboxResourceFactSchema = z.strictObject({
  version: z.literal(1),
  ownerId: z.uuid(),
  executionId: z.uuid(),
  at: z.int().nonnegative(),
  phase: z.enum(["prepared", "dispatch", "target-exit", "closed", "unknown"]),
  reason: sandboxResourceReasonSchema,
  workspaceRoot: z.string().min(1).max(4096),
  mode: z.enum(["read-only", "workspace-write"]),
  taskId: z.string().min(1).max(256).exactOptional(),
  agentId: z.string().min(1).max(256).exactOptional(),
  generation: z.int().nonnegative().exactOptional(),
  networkOwnerId: z.string().min(1).max(128).exactOptional(),
  networkPolicyId: z.string().min(1).max(128).exactOptional(),
});
export type SandboxResourceFact = z.infer<typeof sandboxResourceFactSchema>;
export type SandboxRuntimeIdentity = Pick<
  SandboxResourceFact,
  "mode" | "taskId" | "agentId" | "generation" | "networkOwnerId" | "networkPolicyId"
>;
export interface SandboxExecutionClose {
  stop(): void;
  /** Must confirm the original tree, control channel, artifact and IO, or reject. */
  drain(): Promise<void>;
}
export interface SandboxRuntimeSnapshot {
  readonly ownerId: string;
  readonly state: "open" | "closing" | "closed";
  readonly active: number;
  readonly retained: number;
  readonly confirmed: number;
}
type WindowsCodeRegistrationFailure = "unavailable" | WindowsCheckerCodePreparationFailure;
type WindowsCodeRegistrationResult =
  | { readonly state: "ready" }
  | {
      readonly state: "failed";
      readonly reason: WindowsCodeRegistrationFailure;
      readonly diagnostic?: WindowsCheckerCodeDiagnostic;
    };

const hasCode = (value: unknown, code: string): boolean =>
  value !== null && typeof value === "object" && "code" in value && value.code === code;
function contains(root: string, path: string): boolean {
  const rel = relative(filesystemPathKey(root), filesystemPathKey(path));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** One daemon's actual execution resources. No operation deletes or reuses a directory. */
export class SandboxRuntime {
  readonly ownerId = randomUUID();
  readonly dataDirectory: string;
  readonly runtimeRoot: string;
  readonly #resources = new Set<SandboxRuntimeExecution>();
  readonly #preparations = new Set<Promise<SandboxRuntimeExecution>>();
  readonly #directories = new Map<string, BigIntStats>();
  readonly #windowsStorage: WindowsSandboxRuntimeStorage | undefined;
  #windowsOwnerDirectory: Promise<BigIntStats> | undefined;
  #state: "open" | "closing" | "closed" = "open";
  #confirmed = 0;
  #registration: Promise<WindowsCodeRegistrationResult> | undefined;
  #registrationClosed = false;
  #registrationRequired = false;
  readonly #registrationStop = new AbortController();
  #windows:
    | {
        binding: SandboxNetworkBinding;
        identity: { ownerId: string; policyId: string };
        runtime: WindowsNativeRuntime;
      }
    | undefined;
  #draining: Promise<void> | undefined;
  constructor(private readonly options: { dataDirectory: string; assertCurrent: () => void }) {
    this.dataDirectory = resolve(options.dataDirectory);
    this.runtimeRoot = join(this.dataDirectory, "sandbox", "runtime", this.ownerId);
    if (usesNativeWindowsPrivateStorage())
      this.#windowsStorage = new WindowsSandboxRuntimeStorage();
  }
  assertCurrent(): void {
    if (this.#state !== "open") throw new Error("原沙箱运行时准入已撤销。");
    this.options.assertCurrent();
  }
  get snapshot(): SandboxRuntimeSnapshot {
    return Object.freeze({
      ownerId: this.ownerId,
      state: this.#state,
      active: [...this.#resources].filter((resource) => !resource.retained).length,
      retained: [...this.#resources].filter((resource) => resource.retained).length,
      confirmed: this.#confirmed,
    });
  }
  get hasActiveWork(): boolean {
    return (
      this.#preparations.size !== 0 ||
      this.#resources.size !== 0 ||
      (this.#registration !== undefined && !this.#registrationClosed)
    );
  }
  prepare(
    workspaceRoot: string,
    identity: SandboxRuntimeIdentity,
    signal?: AbortSignal,
  ): Promise<SandboxRuntimeExecution> {
    if (this.#preparations.size >= 1024) return Promise.reject(new Error("沙箱准备资源已达上限。"));
    const operation = this.#prepare(workspaceRoot, identity, signal);
    this.#preparations.add(operation);
    void operation.finally(() => this.#preparations.delete(operation)).catch(() => undefined);
    return operation;
  }
  async #prepare(
    workspaceRoot: string,
    identity: SandboxRuntimeIdentity,
    signal?: AbortSignal,
  ): Promise<SandboxRuntimeExecution> {
    this.assertCurrent();
    if (this.#resources.size >= 1024) throw new Error("沙箱保留资源已达上限，请检查原未关闭执行。");
    signal?.throwIfAborted();
    const canonical = await realpath(workspaceRoot);
    if (contains(canonical, this.runtimeRoot) || contains(this.runtimeRoot, canonical))
      throw new Error("沙箱私有资源根与工作区重叠，未创建执行目录。");
    const fact = sandboxResourceFactSchema.parse({
      ...identity,
      version: 1,
      ownerId: this.ownerId,
      executionId: randomUUID(),
      at: Math.floor(Date.now() / 1000),
      workspaceRoot: canonical,
      phase: "prepared",
      reason: "none",
    });
    const resource = new SandboxRuntimeExecution(this, fact);
    this.#resources.add(resource);
    try {
      let windowsParent: BigIntStats | undefined;
      if (this.#windowsStorage) {
        this.#windowsOwnerDirectory ??= this.#createWindowsOwnerDirectory(this.#windowsStorage);
        windowsParent = await this.#windowsOwnerDirectory;
      } else {
        await this.#directory(this.runtimeRoot);
      }
      this.assertCurrent();
      if (!signal?.aborted) await this.checkDirectories();
      if (!signal?.aborted) {
        await resource.initialize(windowsParent);
        this.assertCurrent();
      }
    } catch (error) {
      resource.retain("prepare_failed");
      throw error;
    }
    if (signal?.aborted) return resource.rejectUnstarted(signal.reason);
    return resource;
  }
  async #createWindowsOwnerDirectory(storage: WindowsSandboxRuntimeStorage): Promise<BigIntStats> {
    let parent = await this.#directory(this.dataDirectory, false);
    const runtimeParent = dirname(this.runtimeRoot);
    for (const path of [dirname(runtimeParent), runtimeParent]) {
      await storage.prepareSharedDirectory(path, parent, () => this.assertCurrent());
      parent = await this.#directory(path, false);
    }
    const receipt = await storage.create(this.runtimeRoot, parent, true, () =>
      this.assertCurrent(),
    );
    const directory = await this.#directory(this.runtimeRoot, false);
    if (directory.dev !== receipt.dev || directory.ino !== receipt.ino)
      throw new Error("原沙箱运行目录不符合创建收据。");
    return directory;
  }
  async #directory(path: string, createMissing = true): Promise<BigIntStats> {
    this.assertCurrent();
    const ancestor = dirname(path);
    if (contains(this.dataDirectory, ancestor)) await this.#directory(ancestor, createMissing);
    let facts: BigIntStats;
    try {
      facts = await lstat(path, { bigint: true });
    } catch (error) {
      if (!hasCode(error, "ENOENT") || !createMissing) throw error;
      const parent = dirname(path);
      if (contains(this.dataDirectory, parent)) await this.#directory(parent);
      else if (filesystemPathKey(await realpath(parent)) !== filesystemPathKey(parent))
        throw new Error("沙箱数据根祖先路径不可确认。");
      this.assertCurrent();
      await this.checkDirectories();
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (cause) {
        if (!hasCode(cause, "EEXIST")) throw cause;
      }
      facts = await lstat(path, { bigint: true });
    }
    if (
      !facts.isDirectory() ||
      facts.isSymbolicLink() ||
      filesystemPathKey(await realpath(path)) !== filesystemPathKey(path)
    )
      throw new Error("沙箱目录不是原规范普通目录。");
    await assertPrivateRuntimePath(path, facts);
    const original = this.#directories.get(path);
    if (original && (original.dev !== facts.dev || original.ino !== facts.ino))
      throw new Error("原沙箱目录被替换。");
    this.#directories.set(path, facts);
    return facts;
  }
  /** Also usable during shutdown; closure must not require new admission. */
  async checkDirectories(): Promise<void> {
    for (const [path, original] of this.#directories) {
      const facts = await lstat(path, { bigint: true });
      if (
        !facts.isDirectory() ||
        facts.isSymbolicLink() ||
        facts.dev !== original.dev ||
        facts.ino !== original.ino
      )
        throw new Error("原沙箱资源目录身份已变化。");
      await assertPrivateRuntimePath(path, facts);
    }
  }
  windowsRuntime(
    binding: SandboxNetworkBinding,
    identity: { ownerId: string; policyId: string },
  ): WindowsNativeRuntime {
    this.assertCurrent();
    if (
      this.#windows &&
      (this.#windows.binding !== binding ||
        this.#windows.identity.ownerId !== identity.ownerId ||
        this.#windows.identity.policyId !== identity.policyId)
    )
      throw new Error("沙箱运行时不能切换原网络owner。");
    this.#windows ??= {
      binding,
      identity: Object.freeze({ ...identity }),
      runtime: new WindowsNativeRuntime({
        dataDirectory: this.dataDirectory,
        ownerId: this.ownerId,
        network: binding,
        networkIdentity: { ...identity },
        authorize: () => this.assertCurrent(),
      }),
    };
    return this.#windows.runtime;
  }

  get requiresWindowsCodeRegistration(): boolean {
    return this.#registrationRequired;
  }

  async recoverWindowsCodeRegistration(signal: AbortSignal): Promise<boolean> {
    return (await this.recoverWindowsCodeRegistrationResult(signal)).state === "ready";
  }

  async recoverWindowsCodeRegistrationResult(
    signal: AbortSignal,
  ): Promise<WindowsCodeRegistrationResult> {
    const cancelledResult = { state: "failed", reason: "cancelled" } as const;
    if (signal.aborted) return cancelledResult;
    if (
      process.platform !== "win32" ||
      typeof __CODANT_STANDALONE__ === "undefined" ||
      !__CODANT_STANDALONE__ ||
      typeof __CODANT_CHECKER_MANIFEST_SHA256__ === "undefined"
    )
      return { state: "failed", reason: "unavailable" };
    this.assertCurrent();
    if (this.#registration === undefined) {
      let hostExecutable: string;
      try {
        hostExecutable = realpathSync.native(process.execPath);
      } catch {
        return { state: "failed", reason: "preflight-failed" };
      }
      const lease = new WindowsCheckerCodeLease({
        dataDirectory: this.dataDirectory,
        hostExecutable,
        manifestSHA256: __CODANT_CHECKER_MANIFEST_SHA256__,
        signal: this.#registrationStop.signal,
        assertCurrent: () => this.assertCurrent(),
        progress: () => {},
      });
      this.#registrationRequired = true;
      this.#registrationClosed = false;
      this.#registration = (async () => {
        const result = await lease.ready.then(
          () => true as const,
          () => lease.preparationFailure ?? "protocol-failed",
        );
        await lease.close();
        lease.assertClosed();
        this.#registrationClosed = true;
        if (result === true) {
          this.#registrationRequired = false;
          return { state: "ready" } as const;
        }
        this.#registration = undefined;
        const diagnostic = lease.preparationDiagnostic;
        return {
          state: "failed",
          reason: result,
          ...(diagnostic === undefined ? {} : { diagnostic }),
        } as const;
      })();
      void this.#registration.catch(() => undefined);
    }
    let revoke!: () => void;
    const cancelled = new Promise<WindowsCodeRegistrationResult>((resolve) => {
      revoke = () => resolve(cancelledResult);
    });
    const listener = addAbortListener(signal, revoke);
    try {
      return await Promise.race([this.#registration, cancelled]);
    } finally {
      listener[Symbol.dispose]();
    }
  }

  stop(): void {
    if (this.#state === "closed") return;
    this.#state = "closing";
    this.#registrationStop.abort();
    this.#windows?.runtime.stop();
    for (const resource of this.#resources) resource.stop();
  }
  drain(): Promise<void> {
    if (this.#draining) return this.#draining;
    this.stop();
    // Accepted initialization retains its original FD acquisition until it has settled.
    const operation = Promise.allSettled([...this.#preparations])
      .then(async () => {
        // The shared owner creation belongs to every waiting execution.
        await this.#windowsStorage?.drainCreation();
        return Promise.allSettled([...this.#resources].map((resource) => resource.drain()));
      })
      .then(async (results) => {
        const failures = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        try {
          await this.#registration;
        } catch (error) {
          failures.push(error);
        }
        try {
          await this.#windows?.runtime.drain();
        } catch (error) {
          failures.push(error);
        }
        try {
          if (failures.length === 0) this.#windowsStorage?.closePins();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length) throw new AggregateError(failures, "原沙箱资源关闭未确认。");
        this.#state = "closed";
      });
    this.#draining = operation;
    void operation
      .finally(() => {
        if (this.#draining === operation) this.#draining = undefined;
      })
      .catch(() => undefined);
    return operation;
  }
  /** Original resource identity only; not a caller-provided closed flag. */
  confirm(resource: SandboxRuntimeExecution): void {
    if (!this.#resources.has(resource) || !resource.confirmed) return;
    this.#resources.delete(resource);
    this.#confirmed++;
  }
}

export class SandboxRuntimeExecution {
  readonly ownerId: string;
  readonly executionId: string;
  readonly dataDirectory: string;
  /** Only this child is writable by the target; facts.jsonl stays outside it. */
  readonly directory: string;
  readonly #namespace: string;
  readonly #facts: string;
  #file: FileHandle | undefined;
  #windowsStorage: WindowsSandboxRuntimeStorage | undefined;
  #original: BigIntStats | undefined;
  #namespaceOriginal: BigIntStats | undefined;
  #closure: SandboxExecutionClose | undefined;
  #tail: Promise<void> = Promise.resolve();
  #writeFailure: unknown;
  #writtenBytes = 0n;
  #stopFailure: unknown;
  #stopped = false;
  #confirmed = false;
  #reason: SandboxResourceReason = "none";
  #dispatched = false;
  #targetExit = false;
  #unknownRecorded = false;
  #closedRecorded = false;
  #draining: Promise<void> | undefined;
  constructor(
    private readonly runtime: SandboxRuntime,
    private readonly initial: SandboxResourceFact,
  ) {
    this.ownerId = initial.ownerId;
    this.executionId = initial.executionId;
    this.dataDirectory = runtime.dataDirectory;
    this.#namespace = join(runtime.runtimeRoot, this.executionId);
    this.directory = join(this.#namespace, "work");
    this.#facts = join(this.#namespace, "facts.jsonl");
  }
  getWindowsRuntime(
    binding: SandboxNetworkBinding,
    identity: { ownerId: string; policyId: string },
  ): WindowsNativeRuntime {
    this.assertCurrent();
    return this.runtime.windowsRuntime(binding, identity);
  }
  get retained(): boolean {
    return this.#reason !== "none";
  }
  get dispatched(): boolean {
    return this.#dispatched;
  }
  get confirmed(): boolean {
    return this.#confirmed;
  }
  assertCurrent(): void {
    this.runtime.assertCurrent();
    if (this.#stopped || this.#confirmed || this.retained || this.#writeFailure !== undefined)
      throw new Error("原沙箱执行资源已停止或未确认。");
  }
  async initialize(windowsParent?: BigIntStats): Promise<void> {
    this.assertCurrent();
    if (windowsParent) this.#windowsStorage = new WindowsSandboxRuntimeStorage();
    const namespaceReceipt =
      this.#windowsStorage && windowsParent
        ? await this.#windowsStorage.create(this.#namespace, windowsParent, true, () =>
            this.assertCurrent(),
          )
        : undefined;
    if (!namespaceReceipt) await mkdir(this.#namespace, { mode: 0o700 });
    this.#namespaceOriginal = await lstat(this.#namespace, { bigint: true });
    if (
      namespaceReceipt &&
      (this.#namespaceOriginal.dev !== namespaceReceipt.dev ||
        this.#namespaceOriginal.ino !== namespaceReceipt.ino)
    )
      throw new Error("原沙箱执行目录不符合创建收据。");
    await assertPrivateRuntimePath(this.#namespace, this.#namespaceOriginal);
    if (this.#windowsStorage) {
      await this.#windowsStorage.create(this.directory, this.#namespaceOriginal, true, () =>
        this.assertCurrent(),
      );
    } else {
      await mkdir(this.directory, { mode: 0o700 });
    }
    await assertPrivateRuntimePath(this.directory, await lstat(this.directory, { bigint: true }));
    const factsReceipt = await this.#windowsStorage?.create(
      this.#facts,
      this.#namespaceOriginal,
      false,
      () => this.assertCurrent(),
    );
    this.#file = await open(this.#facts, factsReceipt ? "r+" : "wx", 0o600);
    this.#original = await this.#file.stat({ bigint: true });
    if (
      factsReceipt &&
      (this.#original.dev !== factsReceipt.dev ||
        this.#original.ino !== factsReceipt.ino ||
        this.#original.nlink !== 1n ||
        this.#original.size !== 0n)
    )
      throw new Error("原沙箱事实文件不符合新建收据。");
    await assertPrivateRuntimePath(this.#facts, this.#original, this.#file.fd);
    await this.#append(this.initial);
  }
  bind(closure: SandboxExecutionClose): void {
    if (
      this.#closure ||
      this.#confirmed ||
      typeof closure.stop !== "function" ||
      typeof closure.drain !== "function"
    )
      throw new Error("沙箱执行只可绑定一次原关闭主体。");
    this.#closure = Object.freeze({
      stop: closure.stop.bind(closure),
      drain: closure.drain.bind(closure),
    });
    if (this.#stopped) this.stop();
  }
  /** A rejected preparation can close only before another owner has assumed execution. */
  async rejectUnstarted(error: unknown): Promise<never> {
    if (this.#closure === undefined && !this.#dispatched && !this.#confirmed) {
      this.#stopped = true;
      try {
        await this.drain();
      } catch (closeError) {
        throw new AggregateError([error, closeError], "命令未派发，原沙箱准备资源关闭未确认。", {
          cause: error,
        });
      }
    }
    throw error;
  }
  record(
    phase: "dispatch" | "target-exit" | "unknown",
    reason: SandboxResourceReason = "none",
  ): Promise<void> {
    sandboxResourceReasonSchema.parse(reason);
    if (phase === "dispatch") {
      this.assertCurrent();
      if (!this.#closure) throw new Error("派发前没有原关闭主体。");
      if (this.#dispatched) return this.#tail;
      this.#dispatched = true;
    } else if (phase === "target-exit") {
      if (!this.#dispatched) throw new Error("未派发的执行不能记录目标退出。");
      if (this.#targetExit) return this.#tail;
      this.#targetExit = true;
    } else {
      this.retain(reason === "none" ? "tree_unconfirmed" : reason);
      if (this.#unknownRecorded) return this.#tail;
      this.#unknownRecorded = true;
    }
    return this.#append({ ...this.initial, phase, reason, at: Math.floor(Date.now() / 1000) });
  }
  retain(reason: SandboxResourceReason): void {
    this.#reason = sandboxResourceReasonSchema.parse(reason);
  }
  stop(): void {
    this.#stopped = true;
    try {
      this.#closure?.stop();
    } catch (error) {
      this.#stopFailure = error;
      this.retain("close_failed");
    }
  }
  #append(fact: SandboxResourceFact): Promise<void> {
    const payload = Buffer.from(JSON.stringify(sandboxResourceFactSchema.parse(fact)) + "\n");
    if (payload.length > 8192) return Promise.reject(new Error("沙箱资源记录超过预算。"));
    const operation = this.#tail.then(async () => {
      if (this.#writeFailure !== undefined) throw this.#writeFailure;
      const file = this.#file;
      if (!file || !this.#original || !this.#namespaceOriginal)
        throw new Error("原沙箱资源记录文件未取得。");
      await this.runtime.checkDirectories();
      const namespace = await lstat(this.#namespace, { bigint: true });
      const path = await lstat(this.#facts, { bigint: true });
      const current = await file.stat({ bigint: true });
      if (
        !namespace.isDirectory() ||
        namespace.isSymbolicLink() ||
        namespace.dev !== this.#namespaceOriginal.dev ||
        namespace.ino !== this.#namespaceOriginal.ino ||
        !path.isFile() ||
        path.isSymbolicLink() ||
        path.nlink !== 1n ||
        path.dev !== this.#original.dev ||
        path.ino !== this.#original.ino ||
        current.dev !== path.dev ||
        current.ino !== path.ino ||
        current.size !== this.#writtenBytes
      )
        throw new Error("原沙箱记录来源发生变化。");
      let offset = 0;
      while (offset < payload.length) {
        const result = await file.write(payload, offset, payload.length - offset, null);
        if (result.bytesWritten < 1) throw new Error("原沙箱资源记录写入未完成。");
        offset += result.bytesWritten;
        this.#writtenBytes += BigInt(result.bytesWritten);
      }
      await file.sync();
    });
    this.#tail = operation.catch((error: unknown) => {
      this.#writeFailure ??= error;
      this.retain("record_failed");
    });
    return operation;
  }
  drain(): Promise<void> {
    if (this.#draining) return this.#draining;
    if (this.#confirmed) return Promise.resolve();
    const operation = (async () => {
      await this.#tail;
      try {
        await this.#windowsStorage?.drainCreation();
        if (this.#closure) await this.#closure.drain();
        else if (this.#dispatched) throw new Error("原派发失去关闭主体。");
        if (this.#writeFailure !== undefined) throw this.#writeFailure;
        if (!this.#closedRecorded && this.#file) {
          await this.#append({
            ...this.initial,
            phase: "closed",
            reason: "none",
            at: Math.floor(Date.now() / 1000),
          });
          this.#closedRecorded = true;
        }
        if (this.#file) {
          await this.#file.close();
          this.#file = undefined;
        }
        this.#windowsStorage?.closePins();
        this.#stopFailure = undefined;
        this.#confirmed = true;
        this.runtime.confirm(this);
      } catch (error) {
        this.retain(this.#writeFailure === undefined ? "close_failed" : "record_failed");
        throw new AggregateError(
          this.#stopFailure === undefined ? [error] : [this.#stopFailure, error],
          "原沙箱执行及记录关闭未确认。",
        );
      }
    })();
    this.#draining = operation;
    void operation
      .finally(() => {
        if (this.#draining === operation) this.#draining = undefined;
      })
      .catch(() => undefined);
    return operation;
  }
}
