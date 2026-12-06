import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import {
  STARTUP_FRAME_LIMIT,
  decodeStartupDiagnostic,
  type StartupDiagnostic,
} from "@codant/api/startup-diagnostic";

/** Evidence belongs only to this child and its original optional fd 3 pipe. */
export class StartupDiagnosticCapture {
  readonly #pipe: Readable | undefined;
  readonly #chunks: Uint8Array[] = [];
  #bytes = 0;
  #invalid = false;
  #ended = false;
  #closed = false;
  #failedExit = false;
  #released = false;

  constructor(child: ChildProcess) {
    child.once("exit", (code) => {
      this.#failedExit = typeof code === "number" && Number.isSafeInteger(code) && code !== 0;
    });
    const pipe = child.stdio?.[3];
    if (
      pipe === undefined ||
      pipe === null ||
      typeof pipe.on !== "function" ||
      typeof pipe.destroy !== "function"
    )
      return;
    this.#pipe = pipe as Readable;
    this.#pipe.on("data", (chunk: unknown) => {
      if (this.#released) return;
      if (
        this.#invalid ||
        this.#ended ||
        this.#closed ||
        !(chunk instanceof Uint8Array) ||
        chunk.byteLength > STARTUP_FRAME_LIMIT - this.#bytes
      ) {
        this.#invalid = true;
        try {
          this.#pipe?.destroy();
        } catch {
          // The original pipe remains unconfirmed; never adopt a partial frame.
        }
        return;
      }
      this.#chunks.push(Uint8Array.from(chunk));
      this.#bytes += chunk.byteLength;
    });
    this.#pipe.once("end", () => {
      this.#ended = true;
    });
    this.#pipe.once("close", () => {
      this.#closed = true;
    });
    this.#pipe.on("error", () => {
      this.#invalid = true;
    });
  }

  /** This is only the original candidate's exit, not the state of competing daemons. */
  get failedExit(): boolean {
    return !this.#released && this.#failedExit;
  }

  diagnostic(): StartupDiagnostic | undefined {
    if (
      this.#released ||
      this.#invalid ||
      !this.#ended ||
      !this.#closed ||
      !this.#failedExit ||
      this.#bytes === 0
    )
      return undefined;
    return decodeStartupDiagnostic(Buffer.concat(this.#chunks, this.#bytes));
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    try {
      if (!this.#closed && this.#pipe !== undefined && !this.#pipe.destroyed) this.#pipe.destroy();
    } catch {
      // A diagnostic pipe failure never replaces the original startup result.
    }
    this.#chunks.length = 0;
    this.#bytes = 0;
  }
}
