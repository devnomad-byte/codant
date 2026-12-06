import type { Readable, Writable } from "node:stream";
import { MCP_PENDING_MAX } from "@codant/core/mcp/protocol";
import type { ExecMode } from "./exec-protocol.js";
import { McpServerProtocol, McpUnknownToolError } from "./mcp-server-protocol.js";
import type { McpServerRequest, McpServerReply, McpServerId } from "./mcp-server-protocol.js";
import {
  MCP_STDIO_WRITE_DEADLINE_MS,
  McpStdioDecoder,
  McpStdioOutput,
  McpStdioWriteError,
} from "./mcp-stdio-wire.js";

type Cleanup = () => Promise<void>;
/** Per original request: explicit cancellation differs from dropping its local observation. */
export class McpRequestContext {
  readonly #abort = new AbortController();
  readonly #cleanup: Cleanup[] = [];
  #cancel: Cleanup | undefined;
  #cancelWork: Promise<void> | undefined;
  #cancelled = false;
  #settling: Promise<void> | undefined;
  #failure: unknown;
  #progress = 0;
  #progressClosed = false;
  get progressCurrent(): boolean {
    return !this.#progressClosed && this.isCurrent();
  }
  sealProgress(): void {
    this.#progressClosed = true;
  }
  constructor(
    readonly hostMode: ExecMode,
    readonly isCurrent: () => boolean,
    private readonly writeProgress?: (progress: number, message: string) => Promise<void>,
  ) {}
  async progress(message: string): Promise<void> {
    if (!this.progressCurrent || this.writeProgress === undefined) return;
    if (this.#progress >= 16 || Buffer.byteLength(message, "utf8") > 16 * 1024)
      throw new Error("Original MCP progress budget exhausted");
    await this.writeProgress(++this.#progress, message);
  }
  get signal(): AbortSignal {
    return this.#abort.signal;
  }
  get cancelled(): boolean {
    return this.#cancelled;
  }
  onCancel(originalTask: Cleanup): void {
    if (this.#cancel !== undefined || this.#settling !== undefined)
      throw new Error("Original MCP task cancellation owner is already fixed or detached");
    this.#cancel = originalTask;
    if (this.#cancelled) this.#runCancel();
  }
  onDetach(originalObservation: Cleanup): void {
    if (this.#settling !== undefined || this.#cleanup.length >= 4)
      throw new Error("MCP observation is detached or full");
    this.#cleanup.push(originalObservation);
  }
  observe<T>(original: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const aborted = (): void => {
        reject(this.signal.reason);
      };
      if (this.signal.aborted) {
        void original.catch(() => {});
        reject(this.signal.reason);
        return;
      }
      this.signal.addEventListener("abort", aborted, { once: true });
      void original.then(resolve, reject).finally(() => {
        this.signal.removeEventListener("abort", aborted);
      });
    });
  }
  cancel(): void {
    if (this.#cancelled) return;
    this.#cancelled = true;
    this.#abort.abort(new Error("Original MCP request was explicitly cancelled"));
    this.#runCancel();
  }
  #runCancel(): void {
    const original = this.#cancel;
    if (original === undefined || this.#cancelWork !== undefined) return;
    this.#cancelWork = Promise.resolve()
      .then(original)
      .catch((error: unknown) => {
        this.#failure ??= error;
      });
  }
  settle(): Promise<void> {
    if (this.#settling !== undefined) return this.#settling;
    this.#abort.abort(new Error("Original MCP observation detached; business is not replayed"));
    this.#settling = (async () => {
      await this.#cancelWork;
      const closed = await Promise.allSettled(
        this.#cleanup.map((original) => Promise.resolve().then(original)),
      );
      const errors = closed.flatMap((item) => (item.status === "rejected" ? [item.reason] : []));
      if (this.#failure !== undefined) errors.unshift(this.#failure);
      if (errors.length > 0) {
        const original = this.#cleanup.filter((_, index) => {
          const item = closed[index];
          return item?.status === "rejected" && !(item.reason instanceof McpStdioLifecycleError);
        });
        throw new McpStdioLifecycleError(errors, original);
      }
    })();
    return this.#settling;
  }
}
/** Retain original cleanup owners when their physical confirmation is still unknown. */
export class McpStdioLifecycleError extends AggregateError {
  readonly closeOriginal: readonly Cleanup[];
  constructor(errors: readonly unknown[], original: readonly Cleanup[]) {
    super(errors, "MCP observation stopped with an unconfirmed original lifecycle");
    this.closeOriginal = [
      ...new Set([
        ...original,
        ...errors.flatMap((error) =>
          error instanceof McpStdioLifecycleError ? error.closeOriginal : [],
        ),
      ]),
    ];
  }
}
export interface McpStdioOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly hostMode: ExecMode;
  readonly dispatch: (
    request: McpServerRequest,
    context: McpRequestContext,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly detach: Cleanup;
}

function isLocalControl(request: McpServerRequest): boolean {
  return (
    request.method === "initialize" ||
    request.method === "server/discover" ||
    request.method === "ping" ||
    request.method === "tools/list"
  );
}

/** Real byte input/output owner; EOF detaches the client, never the daemon's accepted tasks. */
export async function runMcpStdio(options: McpStdioOptions): Promise<void> {
  const gate = new McpServerProtocol();
  const decoder = new McpStdioDecoder();
  const writer = new McpStdioOutput(options.output);
  const jobs = new Map<
    McpServerId,
    { request: McpServerRequest; context: McpRequestContext; work: Promise<void> }
  >();
  const outputs = new Set<Promise<void>>();
  const failures: unknown[] = [];
  let open = true;
  let inputEnded = false;
  let eofDeadline: ReturnType<typeof setTimeout> | undefined;
  let resolveStopped: (() => void) | undefined;
  let detachWork: Promise<void> | undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const detach = (): void => {
    // Close the same daemon observation before awaiting calls that closure must reject.
    detachWork ??= Promise.resolve()
      .then(options.detach)
      .catch((error: unknown) => {
        failures.push(error);
      });
  };
  const stop = (cause?: unknown): void => {
    if (!open) return;
    open = false;
    clearTimeout(eofDeadline);
    if (cause !== undefined) failures.push(cause);
    gate.stop();
    options.input.pause();
    options.input.off("data", data);
    options.input.off("end", ended);
    options.input.off("error", inputError);
    options.input.off("close", inputClosed);
    for (const job of jobs.values()) void job.context.settle().catch(() => {});
    detach();
    resolveStopped?.();
    resolveStopped = undefined;
  };
  const emit = (reply: McpServerReply, current: () => boolean): void => {
    if (outputs.size >= MCP_PENDING_MAX) {
      stop(new Error("MCP protocol reply capacity exceeded"));
      return;
    }
    const work = writer
      .write(reply, current)
      .then(
        () => {},
        (error: unknown) => {
          stop(error);
        },
      )
      .finally(() => {
        outputs.delete(work);
      });
    outputs.add(work);
  };
  const request = (original: McpServerRequest): void => {
    const local = isLocalControl(original);
    const current = (): boolean => open && (!inputEnded || local) && gate.canEmit(original);
    const progressToken = original.progressToken;
    const context = new McpRequestContext(
      options.hostMode,
      current,
      progressToken === undefined
        ? undefined
        : async (progress, message) => {
            try {
              await writer.write(
                {
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: { progressToken, progress, message },
                },
                () => context.progressCurrent,
              );
            } catch (error) {
              stop(error);
              throw error;
            }
          },
    );
    const work = Promise.resolve().then(async () => {
      let delivered = false;
      try {
        if (!context.isCurrent()) return;
        let payload: Readonly<Record<string, unknown>>;
        try {
          payload =
            gate.builtIn(original) ?? (await context.observe(options.dispatch(original, context)));
        } catch (error) {
          if (!context.isCurrent()) return;
          const unknownTool = error instanceof McpUnknownToolError;
          const reply = gate.error(
            original,
            unknownTool ? -32602 : -32603,
            unknownTool
              ? "Unknown MCP tool; use tools/list for the admitted definitions"
              : "MCP request failed; query original accepted IDs without replay",
          );
          context.sealProgress();
          delivered = await writer.write(reply, context.isCurrent);
          return;
        }
        if (context.isCurrent()) {
          let reply: McpServerReply;
          try {
            reply = gate.result(original, payload);
          } catch {
            reply = gate.error(original, -32603, "MCP result exceeds its complete response budget");
          }
          context.sealProgress();
          delivered = await writer.write(reply, context.isCurrent);
        }
      } catch (error) {
        stop(error);
      } finally {
        context.sealProgress();
        try {
          await context.settle();
        } catch (error) {
          if (open) stop(error);
          else failures.push(error);
        }
        // Keep this exact request ID/capacity until its original cleanup has settled.
        gate.finish(original, delivered);
        if (jobs.get(original.id)?.request === original) jobs.delete(original.id);
      }
    });
    jobs.set(original.id, { request: original, context, work });
  };
  const data = (chunk: Buffer): void => {
    if (!open || inputEnded) return;
    try {
      if (!Buffer.isBuffer(chunk)) throw new Error("MCP stdin must supply original bytes");
      for (const frame of decoder.push(chunk)) {
        if (!open) break;
        let value: unknown;
        try {
          value = JSON.parse(frame);
        } catch {
          emit(gate.parseError(), () => open);
          continue;
        }
        const admission = gate.accept(value);
        if (admission.kind === "request") request(admission.request);
        else if (admission.kind === "cancel") {
          const job = jobs.get(admission.request.id);
          if (job?.request === admission.request) job.context.cancel();
        } else if (admission.kind === "reply") {
          emit(admission.reply, admission.fatal ? () => true : () => open);
          if (admission.fatal) stop(new Error("MCP protocol ownership became invalid"));
        }
      }
    } catch (error) {
      stop(error);
    }
  };
  const ended = (): void => {
    if (!open || inputEnded) return;
    try {
      decoder.finish();
    } catch (error) {
      stop(error);
      return;
    }
    inputEnded = true;
    const draining = [...outputs];
    for (const job of jobs.values()) {
      if (isLocalControl(job.request)) draining.push(job.work);
      else void job.context.settle().catch(() => {});
    }
    detach();
    if (draining.length === 0) {
      stop();
      return;
    }
    eofDeadline = setTimeout(() => {
      writer.failPending(
        new Error("MCP stdout control replies did not finish by the stdin EOF deadline"),
      );
      stop();
    }, MCP_STDIO_WRITE_DEADLINE_MS);
    void Promise.allSettled(draining).then(() => stop());
  };
  const inputError = (cause: unknown): void => {
    stop(cause);
  };
  const inputClosed = (): void => {
    if (!inputEnded) stop(new Error("MCP stdin closed; original work remains owned"));
  };
  const outputClosed = (): void => {
    stop(new Error("MCP stdout closed"));
  };
  options.output.on("error", inputError);
  options.output.once("close", outputClosed);
  options.input.once("end", ended);
  options.input.once("error", inputError);
  options.input.once("close", inputClosed);
  options.input.on("data", data);
  if (options.input.readableEnded) ended();
  else if (options.input.destroyed) inputClosed();
  await stopped;
  await Promise.allSettled([...jobs.values()].map((job) => job.work));
  await Promise.allSettled([...outputs]);
  await detachWork;
  const closeOriginal = [options.detach];
  try {
    await writer.close();
  } catch (error) {
    failures.push(error);
    if (error instanceof McpStdioWriteError) closeOriginal.push(error.confirmOriginal);
  }
  options.output.off("error", inputError);
  options.output.off("close", outputClosed);
  if (failures.length > 0) throw new McpStdioLifecycleError(failures, closeOriginal);
}
