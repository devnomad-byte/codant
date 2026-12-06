import type { Socket } from "node:net";

interface ConnectionResource {
  dispose(): void | Promise<void>;
  endInput?(): void | Promise<void>;
}

interface AttachedDisposal {
  readonly resource: ConnectionResource;
  readonly onFailure: (error: unknown) => void;
}

/** Transport lifetime only: disconnect never aborts accepted runtime work. */
export class ConnectionDrain {
  readonly #socket: Socket;
  readonly #timeoutMs: number;
  #inputEnded = false;
  #closed = false;
  #requests = 0;
  #writes = 0;
  #deadline: NodeJS.Timeout | undefined;
  #disposals: AttachedDisposal[] = [];
  #disposalListenersAttached = false;

  constructor(socket: Socket, timeoutMs = 30_000) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    socket.once("end", this.#onEnd);
    socket.once("close", this.#onClose);
  }

  get alive(): boolean {
    return !this.#closed && !this.#socket.destroyed && !this.#socket.writableEnded;
  }

  get accepting(): boolean {
    return !this.#inputEnded && this.alive;
  }

  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void {
    if (!this.accepting) return;
    this.#requests++;
    void (async () => {
      try {
        await operation();
      } catch (error) {
        try {
          onFailure(error);
        } catch (failure) {
          this.#socket.destroy(failure instanceof Error ? failure : new Error(String(failure)));
        }
      } finally {
        this.#requests--;
        this.#maybeEnd();
      }
    })();
  }

  /** End input-bound work at EOF and retain full disposal for physical close. */
  attachDisposal(resource: ConnectionResource, onFailure: (error: unknown) => void): void {
    this.#disposals.push({ resource, onFailure });
    if (this.#disposalListenersAttached) return;
    this.#disposalListenersAttached = true;
    this.#socket.prependOnceListener("end", this.#disposeOnEnd);
    this.#socket.prependOnceListener("close", this.#disposeOnClose);
  }

  readonly #disposeOnEnd = (): void => {
    for (const entry of this.#disposals.toReversed()) this.#startDisposal(entry, true);
  };

  readonly #disposeOnClose = (): void => {
    const disposals = this.#disposals;
    this.#disposals = [];
    this.#socket.removeListener("end", this.#disposeOnEnd);
    for (const entry of disposals.toReversed()) this.#startDisposal(entry, false);
  };

  #startDisposal(entry: AttachedDisposal, waitForEof: boolean): void {
    if (waitForEof) this.#requests++;
    void (async () => {
      try {
        // Invoke synchronously in registration-reverse order; then retain the actual
        // Promise even if disposal itself closes admission or destroys the socket.
        if (waitForEof && entry.resource.endInput !== undefined) await entry.resource.endInput();
        else await entry.resource.dispose();
      } catch (error) {
        try {
          entry.onFailure(error);
        } catch (failure) {
          try {
            this.#socket.destroy(failure instanceof Error ? failure : new Error(String(failure)));
          } catch {
            // Neither a failed error handler nor destroy may skip other resources.
            // Only the original socket close event confirms physical closure.
          }
        }
      } finally {
        if (waitForEof) {
          this.#requests--;
          this.#maybeEnd();
        }
      }
    })();
  }

  write(frame: string, onComplete?: (error?: Error | null) => void): boolean {
    if (!this.alive) return false;
    this.#writes++;
    let completed = false;
    const complete = (error?: Error | null): void => {
      if (completed) return;
      completed = true;
      this.#writes--;
      if (error) this.#socket.destroy(error);
      try {
        onComplete?.(error);
      } finally {
        this.#maybeEnd();
      }
    };
    try {
      return this.#socket.write(frame, complete);
    } catch (error) {
      complete(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  readonly #onEnd = (): void => {
    if (this.#inputEnded || this.#closed) return;
    this.#inputEnded = true;
    // Absolute deadline; notifications and later completions never extend it.
    this.#deadline = setTimeout(() => {
      try {
        process.stderr.write(
          "RPC EOF drain timed out; closing connection without cancelling work.\n",
        );
      } catch {
        /* Diagnostics cannot defeat the absolute close deadline. */
      }
      this.#socket.destroy();
    }, this.#timeoutMs);
    this.#deadline.unref();
    this.#maybeEnd();
  };

  readonly #onClose = (): void => {
    this.#closed = true;
    clearTimeout(this.#deadline);
    this.#socket.removeListener("end", this.#onEnd);
  };

  #maybeEnd(): void {
    if (this.#inputEnded && this.alive && this.#requests === 0 && this.#writes === 0) {
      this.#socket.end();
    }
  }
}
