import { pingParamsSchema, shutdownParamsSchema } from "./protocol.js";

interface LifecycleOptions {
  readonly instanceId: string;
  readonly supportsShutdown: () => boolean;
  readonly requestShutdown?: (() => Promise<void>) | undefined;
  readonly isStopping?: (() => boolean) | undefined;
  readonly send: (value: unknown, onComplete?: (error?: Error | null) => void) => boolean;
  readonly fail: (id: string, code: number, message: string) => void;
}

/** Per-connection ACK ownership; daemon shutdown remains globally idempotent. */
export class DaemonLifecycleRequests {
  readonly #options: LifecycleOptions;
  #pending = false;
  #requested = false;

  constructor(options: LifecycleOptions) {
    this.#options = options;
  }

  handle(id: string, method: string, params: unknown): boolean {
    const o = this.#options;
    if (method === "daemon/ping") {
      if (!pingParamsSchema.safeParse(params).success) o.fail(id, -32602, "Invalid params");
      else o.send({ jsonrpc: "2.0", id, result: { instanceId: o.instanceId } });
    } else if (method === "daemon/shutdown") {
      const input = shutdownParamsSchema.safeParse(params);
      const requestShutdown = o.requestShutdown;
      if (!o.supportsShutdown() || !requestShutdown) o.fail(id, -32601, "Method not found");
      else if (!input.success) o.fail(id, -32602, "Invalid params");
      else if (input.data.instanceId !== o.instanceId)
        o.fail(id, -32003, "Daemon identity mismatch");
      else {
        this.#pending = true;
        o.send(
          { jsonrpc: "2.0", id, result: { accepted: true, instanceId: o.instanceId } },
          (error) => {
            if (error || this.#requested) return;
            this.#requested = true;
            try {
              void requestShutdown().catch(() => this.#reportFailure());
            } catch {
              this.#reportFailure();
            }
          },
        );
      }
    } else if (this.#pending || o.isStopping?.()) o.fail(id, -32004, "Daemon is stopping");
    else return false;
    return true;
  }

  #reportFailure(): void {
    try {
      process.stderr.write("Daemon shutdown failed; inspect runtime state before restarting.\n");
    } catch {
      // Diagnostics must not turn an accepted shutdown into an unhandled rejection.
    }
  }
}
