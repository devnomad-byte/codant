import { createHash, randomUUID } from "node:crypto";

import { EXEC_IO_TIMEOUT_MS, EXEC_POOL_BYTES } from "./exec-protocol.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import {
  SESSION_OUTPUT_CHUNK_BYTES,
  SESSION_OUTPUT_MAX_BYTES,
  SESSION_OUTPUT_NOTICE,
  SESSION_OUTPUT_UNAVAILABLE_CODE,
  sessionOutputEnableParamsSchema,
  sessionOutputReadParamsSchema,
  type SessionOutputFallback,
} from "./session-output-protocol.js";

export class SessionOutputBudget {
  #bytes = 0;

  reserve(bytes: number): (() => void) | undefined {
    if (this.#bytes + bytes > EXEC_POOL_BYTES) return undefined;
    this.#bytes += bytes;
    return () => {
      this.#bytes -= bytes;
    };
  }
}

interface OutputLease {
  readonly data: Buffer;
  readonly release: () => void;
  readonly current: () => boolean;
  readonly deadline: NodeJS.Timeout;
  offset: number;
}

/** Reply bytes are readable only on the connection that received the reference. */
export class SessionOutput {
  readonly #leases = new Map<string, OutputLease>();
  #enabled = false;
  #closed = false;

  constructor(
    private readonly budget: SessionOutputBudget | undefined,
    private readonly send: (value: unknown) => boolean,
    private readonly fail: (id: string, code: number, message: string) => void,
  ) {}

  offer(
    original: string,
    bytes: number,
    fallback: SessionOutputFallback,
    current: () => boolean,
  ): unknown {
    if (
      !this.#enabled ||
      this.#closed ||
      this.#leases.size >= 4 ||
      bytes > SESSION_OUTPUT_MAX_BYTES ||
      !current()
    )
      return fallback;
    const release = this.budget?.reserve(bytes);
    if (release === undefined) return fallback;
    try {
      const data = Buffer.from(original, "utf8");
      const token = randomUUID();
      const sha256 = createHash("sha256").update(data).digest("hex");
      const notification = {
        jsonrpc: "2.0",
        method: "session/outputReady",
        params: { token, bytes, sha256, fallback },
      };
      if (Buffer.byteLength(JSON.stringify(notification) + "\n") > MAX_FRAME_BYTES) {
        release();
        return fallback;
      }
      const deadline = setTimeout(() => this.#release(token), EXEC_IO_TIMEOUT_MS).unref();
      this.#leases.set(token, { data, release, current, deadline, offset: 0 });
      return notification;
    } catch {
      release();
      return fallback;
    }
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "session/outputEnable" && method !== "session/outputRead") return false;
    if (this.budget === undefined || this.#closed) {
      this.fail(id, -32601, "Method not found");
    } else if (method === "session/outputEnable") {
      if (!sessionOutputEnableParamsSchema.safeParse(params).success) {
        this.fail(id, -32602, "Invalid params");
      } else {
        this.#enabled = true;
        this.send({ jsonrpc: "2.0", id, result: { version: 1 } });
      }
    } else {
      this.#read(id, params);
    }
    return true;
  }

  #read(id: string, params: unknown): void {
    const input = sessionOutputReadParamsSchema.safeParse(params);
    if (!input.success || id.length > 256) {
      this.fail(id, -32602, "Invalid params");
      return;
    }
    const { token, offset } = input.data;
    const lease = this.#leases.get(token);
    if (lease === undefined || !lease.current()) {
      this.#release(token);
      this.fail(id, SESSION_OUTPUT_UNAVAILABLE_CODE, SESSION_OUTPUT_NOTICE);
      return;
    }
    if (offset !== lease.offset) {
      this.fail(id, -32602, "Unexpected reply offset");
      return;
    }
    const next = Math.min(offset + SESSION_OUTPUT_CHUNK_BYTES, lease.data.length);
    const dataB64 = lease.data.subarray(offset, next).toString("base64");
    lease.offset = next;
    if (next === lease.data.length) this.#release(token);
    this.send({ jsonrpc: "2.0", id, result: { token, offset, dataB64 } });
  }

  #release(token: string): void {
    const lease = this.#leases.get(token);
    if (lease === undefined) return;
    this.#leases.delete(token);
    clearTimeout(lease.deadline);
    lease.release();
  }

  dispose(): void {
    this.#closed = true;
    for (const token of this.#leases.keys()) this.#release(token);
  }
}
