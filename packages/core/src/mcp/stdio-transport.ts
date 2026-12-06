/** MCP stdio: original write queue, actual process-close ownership and bounded shutdown. */
import { TextDecoder } from "node:util";
import type {
  JsonRpcMessage,
  McpTransport,
  McpSendOptions,
  McpCapacityResolver,
} from "./contracts.js";
import { spawnMcpProcess, type McpProcessInput } from "./process-spawn.js";
import type { McpProjection } from "./redaction.js";
import { McpCapacityRequest } from "./capacity-request.js";
import {
  assertBoundedJson,
  protocolRecord,
  MCP_PENDING_MAX,
  MCP_LEGACY_VERSIONS,
  MCP_MODERN_PROTOCOL_VERSION,
} from "./protocol.js";
import type { McpProtocolConfiguration, McpProtocolEra } from "./protocol.js";

interface StdioCapacityOwner {
  readonly transport: StdioTransport;
  readonly id: number;
  readonly capacity: McpCapacityRequest;
  readonly era: McpProtocolEra;
  originalWrite?: Promise<void>;
  writeConfirmed: boolean;
  replyConfirmed: boolean;
}

export class StdioTransport implements McpTransport {
  readonly kind = "stdio" as const;
  readonly confirmsSend = true;
  readonly #process;
  readonly #secrets: readonly string[];
  readonly #callbacks: ((message: unknown) => void)[] = [];
  readonly #closeCallbacks: ((cause?: unknown) => void)[] = [];
  readonly #closeFailures: unknown[] = [];
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  readonly #stderrDecoder = new TextDecoder("utf-8");
  #buffer = "";
  #stderrTail = "";
  #stderrPending = "";
  #stderrTruncated = false;
  readonly #actualWrites = new Set<Promise<void>>();
  readonly #requests = new Map<number, StdioCapacityOwner | undefined>();
  readonly #operations = new Set<Promise<void>>();
  readonly #lifetime = new AbortController();
  #configuration: McpProtocolConfiguration | undefined;
  #closed = false;
  #processClosed = false;
  #exited = false;
  #shutdownStarted = false;
  #cause: unknown;
  #queued = 0;
  #tail = Promise.resolve();
  #active: ((error: Error) => void) | undefined;
  #grace: ReturnType<typeof setTimeout> | undefined;
  #deadline: ReturnType<typeof setTimeout> | undefined;
  #resolveClosed = (): void => undefined;
  #rejectDeadline: ((error: unknown) => void) | undefined;
  readonly #drained = new Promise<void>((resolve) => {
    this.#resolveClosed = resolve;
  });
  readonly #closingDeadline = new Promise<never>((_, reject) => {
    this.#rejectDeadline = reject;
  });

  constructor(
    input: McpProcessInput,
    private readonly projection?: McpProjection,
    private readonly capacity?: McpCapacityResolver,
  ) {
    const secrets = new Set<string>();
    for (const [key, value] of Object.entries(
      projection === undefined ? { ...process.env, ...input.env } : {},
    )) {
      if (/token|secret|password|credential|api.?key|authorization/i.test(key) && value)
        secrets.add(value);
    }
    for (let index = 0; projection === undefined && index < input.args.length; index += 1) {
      const arg = input.args[index]!;
      if (!/^--?[^=]*(?:token|secret|password|credential|api.?key|authorization)/i.test(arg))
        continue;
      const equal = arg.indexOf("=");
      const value = equal < 0 ? input.args[index + 1] : arg.slice(equal + 1);
      if (value) secrets.add(value);
    }
    if (secrets.size > 128 || [...secrets].some((value) => Buffer.byteLength(value) > 64 * 1024))
      throw new Error("MCP credential redaction bounds exceeded");
    this.#secrets = Object.freeze([...secrets].sort((a, b) => b.length - a.length));
    void this.#closingDeadline.catch(() => undefined);
    this.#process = spawnMcpProcess(input);
    this.#process.stdout.on("data", (chunk: Buffer) => {
      if (this.#closed) return;
      try {
        this.#feed(this.#decoder.decode(chunk, { stream: true }));
      } catch (error) {
        this.#stop("MCP stdout is invalid UTF-8 or framing", error);
      }
    });
    this.#process.stderr.on("data", (chunk: Buffer) => {
      if (chunk.byteLength > 4 * 1024 * 1024) {
        this.#stop("MCP stderr chunk exceeds limit");
        return;
      }
      this.#stderr(this.#stderrDecoder.decode(chunk, { stream: true }));
    });
    const onError = (error: Error): void => {
      if (this.#closed) {
        if (this.#closeFailures.length < 128) this.#closeFailures.push(error);
      } else this.#stop("MCP process or pipe error", error);
    };
    this.#process.on("error", onError);
    this.#process.stdin.on("error", onError);
    this.#process.stdout.on("error", onError);
    this.#process.stderr.on("error", onError);
    this.#process.stdin.on("close", () => this.#stop("MCP stdin closed"));
    this.#process.stdout.on("close", () => {
      if (!this.#closed) {
        try {
          this.#feed(this.#decoder.decode());
          if (this.#buffer.trim().length > 0)
            throw new Error("MCP stdout ended with an incomplete frame");
        } catch (error) {
          this.#stop("MCP stdout ended with invalid framing", error);
        }
      }
      this.#stop("MCP stdout closed");
    });
    this.#process.on("exit", () => {
      this.#exited = true;
      this.#stop("MCP server process exited");
    });
    this.#process.once("close", () => {
      this.#processClosed = true;
      if (this.#grace !== undefined) clearTimeout(this.#grace);
      this.#stderr(this.#stderrDecoder.decode(), true);
      this.#stop("MCP server process closed");
      this.#maybeClosed();
    });
  }

  get diagnostics(): string {
    return this.#stderrTail.trim();
  }

  get capacityControlled(): boolean {
    return this.capacity !== undefined;
  }

  configureProtocol(next: McpProtocolConfiguration): void {
    if (
      this.#closed ||
      !["legacy", "modern"].includes(next.era) ||
      !["probe", "selected"].includes(next.phase) ||
      (next.era === "modern"
        ? next.version !== MCP_MODERN_PROTOCOL_VERSION
        : !MCP_LEGACY_VERSIONS.includes(next.version))
    )
      throw new Error("MCP stdio protocol configuration is invalid");
    if (
      this.#configuration?.phase === "selected" &&
      (next.phase !== "selected" ||
        next.era !== this.#configuration.era ||
        next.version !== this.#configuration.version)
    )
      throw new Error("MCP stdio selected protocol epoch cannot change");
    this.#configuration = Object.freeze({ ...next });
  }

  send(message: JsonRpcMessage, options: McpSendOptions = {}): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("MCP 服务器进程已退出"));
    if (this.#queued >= 256) return Promise.reject(new Error("MCP write queue exceeds limit"));
    this.#queued += 1;
    const operation = this.#write(message, options).finally(() => {
      this.#queued -= 1;
      this.#operations.delete(operation);
    });
    this.#operations.add(operation);
    return operation;
  }

  async #write(message: JsonRpcMessage, options: McpSendOptions): Promise<void> {
    if (this.capacity === undefined || message.method !== "tools/call") {
      await this.#enqueueWrite(message, options);
      return;
    }
    if (
      typeof message.id !== "number" ||
      !Number.isSafeInteger(message.id) ||
      this.#requests.has(message.id) ||
      this.#requests.size >= MCP_PENDING_MAX ||
      this.#configuration?.phase !== "selected"
    )
      throw new Error("MCP associated request identity or capacity owner is unavailable");
    const id = message.id,
      era = this.#configuration.era;
    // Reserve the ID before asynchronous configuration; all waiters share the original 64 limit.
    this.#requests.set(id, undefined);
    let owner: StdioCapacityOwner | undefined;
    try {
      const signal = AbortSignal.any([
        this.#lifetime.signal,
        ...(options.signal === undefined ? [] : [options.signal]),
      ]);
      signal.throwIfAborted();
      const reference = await this.capacity(options.capacityContext);
      signal.throwIfAborted();
      assertBoundedJson(message);
      const capacity = new McpCapacityRequest(reference, message, signal);
      owner = {
        transport: this,
        id,
        capacity,
        era,
        writeConfirmed: false,
        replyConfirmed: false,
      };
      this.#requests.set(id, owner);
      // Re-admission is only for this original held request; sent tools are never replayed.
      do {
        await capacity.acquire();
      } while (
        !(await this.#enqueueWrite(capacity.wire, { ...options, signal: capacity.signal }, owner))
      );
    } finally {
      if (owner === undefined || !owner.capacity.sent) {
        this.#requests.delete(id);
        owner?.capacity.finish(true, false);
      }
    }
  }

  #enqueueWrite(
    message: JsonRpcMessage,
    options: McpSendOptions,
    owner?: StdioCapacityOwner,
  ): Promise<boolean> {
    // Only physical writes serialize; quota waits must not block cancellation/control messages.
    const original = this.#tail.then(() => this.#writeBody(message, options, owner));
    this.#tail = original.then(
      () => undefined,
      () => undefined,
    );
    return original;
  }

  #writeBody(
    message: JsonRpcMessage,
    options: McpSendOptions,
    owner?: StdioCapacityOwner,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const stdin = this.#process.stdin;
      if (!stdin || this.#closed) {
        reject(new Error("MCP stdin 已关闭"));
        return;
      }
      let settled = false,
        returned = false,
        written = false,
        writable = false,
        drained = false,
        started = false,
        aborted = false;
      let actualFinish: (() => void) | undefined;
      const finish = (error?: unknown, sent = true): void => {
        if (settled) return;
        settled = true;
        this.#active = undefined;
        stdin.off("drain", onDrain);
        options.signal?.removeEventListener("abort", onAbort);
        if (error !== undefined) reject(error);
        else resolve(sent);
      };
      const complete = (): void => {
        if (returned && written && (writable || drained)) {
          if (owner !== undefined) {
            owner.writeConfirmed = true;
            this.#completeRequest(owner);
          }
          finish(aborted ? new Error("MCP write aborted") : undefined);
        }
      };
      const onDrain = (): void => {
        drained = true;
        complete();
      };
      const onAbort = (): void => {
        aborted = true;
        if (!started) finish(new Error("MCP write aborted"));
      };
      this.#active = finish;
      stdin.once("drain", onDrain);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const line = `${owner?.capacity.body ?? JSON.stringify(message)}\n`;
        if (Buffer.byteLength(line) > 4 * 1024 * 1024)
          throw new Error("MCP message exceeds 4 MiB limit");
        options.signal?.throwIfAborted();
        const beforeSend = (): void => {
          options.beforeSend?.();
          options.signal?.throwIfAborted();
          if (this.#closed) throw new Error("MCP stdin 已关闭");
        };
        if (owner === undefined) beforeSend();
        else if (!owner.capacity.markSent(owner, beforeSend)) {
          finish(undefined, false);
          return;
        }
        options.signal?.throwIfAborted();
        if (this.#closed) throw new Error("MCP stdin 已关闭");
        if (settled) return;
        started = true;
        let actualDone!: () => void;
        const actual = new Promise<void>((complete) => {
          actualDone = complete;
        });
        this.#actualWrites.add(actual);
        if (owner !== undefined) owner.originalWrite = actual;
        let actualSettled = false;
        actualFinish = (): void => {
          if (actualSettled) return;
          actualSettled = true;
          this.#actualWrites.delete(actual);
          actualDone();
          this.#maybeClosed();
        };
        options.onSent?.();
        writable = stdin.write(line, (error) => {
          actualFinish?.();
          if (error) {
            this.#stop("MCP stdin write failed", error);
            return;
          }
          written = true;
          complete();
        });
        returned = true;
        complete();
      } catch (error) {
        actualFinish?.();
        finish(error);
      }
    });
  }

  onMessage(callback: (message: unknown) => void): void {
    if (this.#callbacks.length >= 64) throw new Error("MCP message observer limit exceeded");
    this.#callbacks.push(callback);
  }

  onClose(callback: (cause?: unknown) => void): void {
    if (this.#closed) {
      callback(this.#cause);
      return;
    }
    if (this.#closeCallbacks.length >= 64) throw new Error("MCP close observer limit exceeded");
    this.#closeCallbacks.push(callback);
  }

  close(): void {
    this.#stop("MCP connection closed");
  }

  #stderr(text: string, final = false): void {
    if (
      this.projection?.diagnosticsSafe === false ||
      this.#secrets.some((value) => /[\r\n]/.test(value))
    )
      return;
    for (const char of text) {
      if (char === "\n") {
        if (!this.#stderrTruncated) this.#diagnostic(this.#stderrPending + "\n");
        this.#stderrPending = "";
        this.#stderrTruncated = false;
      } else if (!this.#stderrTruncated) {
        this.#stderrPending += char;
        if (this.#stderrPending.length > 128 * 1024) {
          this.#stderrPending = "";
          this.#stderrTruncated = true;
          this.#diagnostic("[MCP stderr line truncated]\n");
        }
      }
    }
    if (final) {
      if (!this.#stderrTruncated) this.#diagnostic(this.#stderrPending);
      this.#stderrPending = "";
    }
  }

  #maybeClosed(): void {
    if (!this.#processClosed || this.#actualWrites.size > 0) return;
    if (this.#deadline !== undefined) clearTimeout(this.#deadline);
    for (const owner of this.#requests.values()) {
      if (owner === undefined || !owner.capacity.sent) continue;
      this.#requests.delete(owner.id);
      owner.capacity.finish(true, false);
    }
    this.#resolveClosed();
  }

  #completeRequest(owner: StdioCapacityOwner): void {
    if (!owner.writeConfirmed || !owner.replyConfirmed) return;
    this.#requests.delete(owner.id);
    owner.capacity.finish(true, true);
  }

  #reply(message: unknown): void {
    if (
      !protocolRecord(message) ||
      Object.hasOwn(message, "method") ||
      typeof message.id !== "number" ||
      !Number.isSafeInteger(message.id)
    )
      return;
    const owner = this.#requests.get(message.id);
    if (owner === undefined || !owner.capacity.sent || owner.replyConfirmed) return;
    assertBoundedJson(message);
    if (
      message.jsonrpc !== "2.0" ||
      Object.hasOwn(message, "result") === Object.hasOwn(message, "error") ||
      (Object.hasOwn(message, "error") &&
        (!protocolRecord(message.error) ||
          !Number.isSafeInteger(message.error.code) ||
          typeof message.error.message !== "string"))
    )
      return;
    owner.capacity.terminal(message, owner.era);
    owner.replyConfirmed = true;
    this.#completeRequest(owner);
  }

  #diagnostic(text: string): void {
    let safe = text;
    for (const secret of this.#secrets) safe = safe.split(secret).join("[redacted]");
    safe = this.projection?.text(safe) ?? safe;
    safe = safe.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "?");
    this.#stderrTail = (this.#stderrTail + safe).slice(-2000);
  }

  #stop(message: string, cause?: unknown): void {
    if (!this.#closed) {
      this.#closed = true;
      this.#lifetime.abort(new Error(message));
      this.#cause = cause;
      this.#diagnostic("\n" + message);
      this.#active?.(new Error(message, cause === undefined ? undefined : { cause }));
      for (const callback of this.#closeCallbacks) {
        try {
          callback(cause);
        } catch (error) {
          this.#closeFailures.push(error);
        }
      }
      this.#closeCallbacks.length = 0;
    }
    this.#shutdown();
  }

  #shutdown(): void {
    if (this.#shutdownStarted || (this.#processClosed && this.#actualWrites.size === 0)) return;
    this.#shutdownStarted = true;
    this.#deadline = setTimeout(() => {
      const error = new Error(
        "MCP close_failed: original process close or write callback was not confirmed",
        this.#cause === undefined ? undefined : { cause: this.#cause },
      );
      this.#rejectDeadline?.(
        new AggregateError([...this.#closeFailures, error], "MCP stdio close_failed", {
          cause: error,
        }),
      );
    }, 2000);
    if (this.#processClosed) return;
    try {
      this.#process.stdin.end();
    } catch (error) {
      this.#closeFailures.push(error);
    }
    if (this.#processClosed) return;
    this.#grace = setTimeout(() => {
      if (this.#processClosed || this.#exited) return;
      try {
        if (!this.#process.kill())
          this.#closeFailures.push(new Error("MCP original process termination was not accepted"));
      } catch (error) {
        this.#closeFailures.push(error);
      }
    }, 250);
  }

  async drain(): Promise<void> {
    await Promise.race([
      this.#drained.then(() => Promise.allSettled([...this.#operations])),
      this.#closingDeadline,
    ]);
    if (this.#closeFailures.length > 0)
      throw new AggregateError(
        [...this.#closeFailures],
        "MCP stdio close_failed",
        this.#cause === undefined ? undefined : { cause: this.#cause },
      );
  }

  #feed(text: string): void {
    if (this.#closed) return;
    if (Buffer.byteLength(text) > 4 * 1024 * 1024 + 2)
      throw new Error("MCP stdout chunk exceeds 4 MiB");
    this.#buffer += text;
    let boundary = this.#buffer.indexOf("\n");
    while (boundary !== -1) {
      const frame = this.#buffer.slice(0, boundary);
      const raw = frame.endsWith("\r") ? frame.slice(0, -1) : frame;
      const line = raw.trim();
      this.#buffer = this.#buffer.slice(boundary + 1);
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error("MCP frame exceeds 4 MiB");
      if (line.length > 0) {
        const message: unknown = JSON.parse(line);
        if (!message || typeof message !== "object" || Array.isArray(message))
          throw new Error("MCP frame must be an object");
        this.#reply(message);
        for (const callback of this.#callbacks) {
          if (this.#closed) return;
          callback(message);
        }
      }
      boundary = this.#buffer.indexOf("\n");
    }
    if (Buffer.byteLength(this.#buffer) > 4 * 1024 * 1024 + (this.#buffer.endsWith("\r") ? 1 : 0))
      throw new Error("MCP partial frame exceeds 4 MiB");
  }
}
